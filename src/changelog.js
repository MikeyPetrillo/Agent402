import { freePreviewOn } from "./seller-free-preview-copy.js";
import { newsletterOn, newsletterFormHtml, newsletterScript } from "./newsletter-form.js";
import { weeklyNoteOn } from "./seller-weekly-note-copy.js";
import { firstSaleMailOn } from "./seller-first-sale-copy.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { sanctionsGeoBlockEnabled } from "./sanctioned-regions.js";
import { upstreamKeyEnabled, upstreamKeyAnyTool } from "./upstream-key.js";
import { stockToolServed } from "./tools/stock-provider.js";
import { OFFER_SWEEP_FIRST_MS, OFFER_SWEEP_INTERVAL_MS } from "./mpp-subscription-retention.js";
import { READBACK_FIRST_MS, READBACK_INTERVAL_MS, READBACK_PENDING_INTERVAL_MS } from "./card-refund-readback.js";
import { DEFAULT_WITHHELD_USER_AGENT_PREFIXES, mppOfferGateEnabled } from "./mpp-offer-gate.js";
import { mppMethodsSummary, tempoOffersOusd } from "./mpp-offers.js";
import { creditsSalesEnabled, creditsConnectorOn, creditsPersonalUsOn, creditsPromoCodesOn, creditsPersonalAllOn, creditsCryptoOn, creditsApiPurchaseOn } from "./credits-sales.js";
import { awsListingNamed } from "./aws-presence.js";
import { mediaMeterEnabled, meterEnabled } from "./gateway-meter.js";
import { starterOffered } from "./credits-starter.js";
import { cashcatAcceptOn } from "./cashcat-accept.js";
import { jobNotifyEnabled } from "./job-notify.js";
import { mppSessionsConfigured, mppSessionOfferPublic } from "./mpp-sessions.js";
import { judgeLongOffered } from "./tools/judge-kit.js";
import { firstCallAllowanceEnabled } from "./first-call-allowance.js";
import { offerSigningEnabled } from "./offer-signing.js";
import { svmStructureMode } from "./svm-structure-check.js";
import { postQuantumPublished } from "./receipt-post-quantum.js";
import { lightningAnyEnabled, mppLightningEnabled, x402LnbtcEnabled, l402Enabled } from "./lightning-config.js";
import { contractorReportEnabled } from "./contractor-report-switch.js";
import { formInboxOffered } from "./form-inbox-copy.js";
import { batchJobsEnabled, batchMaxItems, batchDiscountText } from "./tools/batch-kit.js";
import { walletPayOn } from "./wallet-pay.js";
import { lastAnswerOn } from "./credits-last-answer.js";
import { homeMarkdownOn } from "./home-markdown.js";
import { a2aEnabled } from "./a2a-switch.js";
import { requestBoardOn, requestBoardBuyOn, requestBoardOffersOn } from "./request-board-switch.js";
import { sponsoredListingsEnabled, sellerAdsShown, sellerAdsForSale, sellerAdsUsdc, sellerAdsFreeWeeks } from "./sponsored-switch.js";
import { coinAlertsEnabled } from "./coin-alert-switch.js";
import { rugcheckEnabled } from "./rugcheck-switch.js";
import { heicDecodeEnabled } from "./heic-switch.js";
import { bnbRailEnabled } from "./bnb-rail.js";
import { onrampConfig } from "./onramp-session.js";
import { companiesHouseEnabled } from "./companies-house-switch.js";
import { mcpSkillsEnabled } from "./mcp-skills-switch.js";
import { webBotAuthEnabled } from "./web-bot-auth.js";
import { mppSubscriptionsEnabled } from "./mpp-subscriptions.js";
import { walletSignInEnabled } from "./wallet-sign-in.js";
import { referralOffered } from "./referral-gate.js";
import { linkIdentityPerkEnabled } from "./link-identity.js";
import { crawlIntervalLabel, slowOriginIntervalLabel, spanLabel as span, LIVE_QUOTE_MAX_AGE_MS } from "./crawl-cadence.js";
import { STT_TIERS, MAX_AUDIO_BYTES as STT_MAX_AUDIO_BYTES, TRANSCRIBE_LONG_RUN_SECONDS, sttLongEnabled, sttAdditions } from "./tools/stt-kit.js";
import { speechAdditions, tierAllows } from "./tools/llm-gateway-kit.js";
import { CSV_ANSWER_MAX_BYTES } from "./tools/kit.js";
import { returningWalletEnabled, WALLET_HINT_HEADER, WALLET_PROOF_HEADER } from "./returning-wallet.js";
import { BOARD_REFRESH_MS } from "./refresh-cadence.js";
import { tempoGasSponsorConfig, chargeSponsorAccount } from "./tempo-charge-sponsor.js";
import { settleFirstCopyOn, SETTLE_FIRST_MARK, SETTLE_FIRST_HISTORY_2026_11_22 } from "./settle-first-copy.js";
import { lifetimeMs as priceWebhookLifetimeMs, maxPerRegistrant as priceWebhookMaxPerRegistrant } from "./price-webhooks.js";
import { UPTO_GAS_SPONSOR_DEFAULTS } from "./upto-gas-budget.js";
import { cheaperRetryEnabled } from "./cheaper-retry.js";
import { receiptLogEnabled } from "./receipt-log-switch.js";
import { keptAnswerCopiesOn } from "./idempotency-durable.js";
import { burnEnabled } from "./tools/video-join-kit.js";
import { REVISIT_CAP_MS, DAILY_BUDGET, REGISTRATION_HOURLY_MAX, REGISTRATION_HOST_HOURLY_MAX, REGISTRATION_PACE_MS, THROTTLE_DEFAULT_MS, THROTTLE_MAX_MS, REQUEST_LOG_KEEP_MS, revisitIntervalMs, probeShareLabel } from "./seller-load.js";
import { proseHtml, proseCodeHtml } from "./prose-html.js";

// An entry about an offer that was removed before any server here sold it: kept
// as CHANGELOG.md records it, shown nowhere.
export const noLongerOffered = () => false;

// A timer figure as an entry prints it, read from the module that runs it.
const mins = (ms) => { const n = Math.round(ms / 60_000); return n === 1 ? "a minute" : `${n} minutes`; };

// The Solana payment check entry: shown while this server refuses on it.
const svmStructureRefuses = () => svmStructureMode() === "refuse";

// The OUSD entry: shown while this server's Tempo challenges include OUSD
// (src/mpp-offers.js reads the same list for its Visa CLI sentence).
export const stockHistoryShown = () => stockToolServed("stock-history");
export const tempoOusdShown = () => tempoOffersOusd();

// The offer gate entry: shown while this server sends MPP challenges and the
// gate is on (src/mpp-offer-gate.js).
const mppOfferGateShown = () => mppMethodsSummary().enabled && mppOfferGateEnabled();

// The named audio model entries: shown while this server serves at least one
// such model on the route the entry is about (src/speech-additions.js: the
// NAMED_AUDIO_MODELS switch and the model's admission, read at call time).
export const namedSpeechShown = () => process.env.OPENROUTER_TTS_ENABLED === "true" && speechAdditions().length > 0;
// The entry about one named speech model: shown while this server serves that model.
export const ELEVEN_V3_CONVERSATIONAL = "elevenlabs/eleven-v3-conversational";
export const elevenV3ConversationalShown = () => namedSpeechShown() && speechAdditions().some((m) => m.id === ELEVEN_V3_CONVERSATIONAL);
export const namedTranscriptionShown = () => Object.keys(STT_TIERS).some((slug) => (slug !== "transcribe-long" || sttLongEnabled()) && sttAdditions(slug).length > 0);
// The transcription models measured 2026-12-13: their entry shows while this
// server serves any of them on a tier it serves.
export const NEWER_TRANSCRIBERS = Object.freeze(["microsoft/mai-transcribe-2.5", "cohere/transcribe-2", "cohere/transcribe-2-nano"]);
export const newerTranscribersShown = () => Object.keys(STT_TIERS).some((slug) => (slug !== "transcribe-long" || sttLongEnabled()) && sttAdditions(slug).some((m) => NEWER_TRANSCRIBERS.includes(m.id)));
// gpt-6.3-astra is served on premium only while the cost table carries its row
// (ROW_GATED_IDS in llm-gateway-kit.js), so its entry reads the same gate.
export const GPT_6_3_ASTRA = "openai/gpt-6.3-astra";
export const gpt63AstraShown = () => tierAllows("v1-chat-premium", GPT_6_3_ASTRA);

// The Tempo fee sponsorship entry: shown while this server offers Tempo and
// sponsors its fee (src/tempo-charge-sponsor.js: the switch and the key).
const tempoGasSponsorShown = () => mppMethodsSummary().enabled && tempoGasSponsorConfig().enabled && chargeSponsorAccount() !== null;

// The price webhook figures an entry prints, as this server is set (src/price-webhooks.js).
const WEBHOOK_LIFETIME_DAYS = Math.round(priceWebhookLifetimeMs() / 86_400_000);
const WEBHOOK_PER_WALLET = priceWebhookMaxPerRegistrant();

// The settle-first entry: shown while runs can settle first (on unless
// GATEWAY_SETTLE_FIRST=off). A dated entry's words are frozen as written.

// An entry with `shownWhen` describes something a switch sells: the page and
// the feed show it only while that function reads true (CHANGELOG.md scopes
// the same item to a server that sets the switch).
// The Onramp link route is registered only while its own key is set (server.js).
const onrampSessionOffered = () => onrampConfig() !== null;
const ENTRIES = [
  // 2.29.22 begin
  {
    date: "2027-01-01",
    title: "A new error code in the packages, a header on answers kept without a key, privacy page updates and corrected price claims",
    items: [
      "Packages: Breaking: in agent402-client and every adapter package, JavaScript and Python, the error thrown when a paid tool is called with no way to pay now has `code` `\"PAYMENT_SETUP_REQUIRED\"`. It was `\"WALLET_REQUIRED\"`. agent402-client and the two Python packages, agent402-structured-tools and agent402-worker-functions, move to 1.0.0 for this change; the other adapter packages move to a new 0.x version. Earlier versions of the adapter packages that install agent402-client keep the earlier client and the earlier code. Code that compares `e.code` with the string `\"WALLET_REQUIRED\"`, or uses that string as a `switch` case, stops matching once you update: compare with `\"PAYMENT_SETUP_REQUIRED\"`. With `returnErrors: true` (`return_errors=True` in Python), `error.code` in the result changed the same way. So did `agent402Code` in the results of agent402-actions-plugin and the Python agent402-worker-functions, and the code in brackets in the failure text of the JavaScript agent402-worker-functions. Code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working. The old string is on the error as `e.legacyCode` (`legacy_code` in Python). Two constants are new, `PAYMENT_SETUP_REQUIRED` and `WALLET_REQUIRED`, and both equal the new string. The class keeps its name and is also exported as `PaymentSetupRequiredError`; `instanceof` holds for both names.",
      "Packages: agent402-client 1.0.0: the new code. `verifyReceipt` and `verifyReceiptInclusion` also accept the published key document or a saved pin file as `keys`, and `verifyReceiptInclusion` answers with `detail`, one sentence on the reason.",
      "Packages: agent402-messages-tools, agent402-function-tools, agent402-function-calling, agent402-agent-loop-tools and agent402-actions-plugin 0.7.0, agent402-action-provider 0.6.0 and agent402-worker-functions 0.4.0: the new code, and each needs agent402-client 1.0.0 or later.",
      "Packages: agent402-stream-tools and agent402-structured-tools 0.6.0, agent402-dev-kit-tools and agent402-runner-tools 0.5.0: the new code.",
      "Packages: The Python packages agent402-structured-tools 1.0.0 and agent402-worker-functions 1.0.0: the new code, with `legacy_code`.",
      "Packages: The READMEs of agent402-messages-tools, agent402-function-tools, agent402-function-calling and agent402-agent-loop-tools open with an example that needs no LLM key, credits key or wallet: it loads the tools and runs one free tool.",
      "Packages: agent402-receipt-verify 0.3.0: a command that is missing a value names it in one line before the usage text, and an option with no value, an empty value or an unknown name exits 2 and is named. Before, the check it asked for was skipped without a word. `<command> --help` on its own prints the usage; for the `check` commands it exits 2, so a receipt read from elsewhere cannot pass as a request for help. In code, `verifyReceipt` checks every value it is given, also an empty one, and both the body and the digest when it is given both. `read-root` refuses a node address that is not an http or https URL, and says when a day has not ended yet or is too far back to have an entry. A JSON file that does not parse is named. A check with no pin file yet says which `pin` command to run. A receipt whose `iat` is not a date string is refused as `iat_not_a_date`, where it was `key_not_valid_at_issue`. `check-report` on a file that is not a report gives only that reason. The package holds a sample receipt with its own test key to try `check` on; no server's keys accept it.",
      "Packages: agent402-mcp 0.25.4 uses the current MPP package. With `AGENT402_PURCHASE_RECORD_URL` set to the `https` address of a purchase record you choose, `pay.fetch` sends it the URL it is about to call, without the query, and the HTTP method, and shows the date of the last delivery it has in the approval prompt. It is off unless you set it, and it never changes what is paid.",
      "Packages: agent402-mcp: when a seller's 402 can be paid on more than one network, `pay.fetch` reads what your wallet holds on Base and on Solana and pays the cheapest option, Base first when prices are equal, leaving out one a balance read shows it cannot cover. On Solana it counts only the token account the payment is signed from. Before, it signed for the cheapest option without looking, and the payment was refused when the coin was on another network. If every balance can be read and none is enough, it signs no payment for them and says how much is short on each network. A balance on any other network is not read: such an option is still paid first when it costs less, and if it is refused for lack of funds the answer names the dearer option a balance read covers, and its price. A catalog call chooses between Base and Solana the same way when both an EVM key and a Solana key are set.",
      "Packages: agent402-mcp: `pay.fetch` now honors `AGENT402_NETWORKS`, which it ignored before: it pays an x402 or Tempo offer only on a network you list, and refuses a 402 with none of them before anything is signed. In `pay.fetch` and in catalog calls the order you list decides between options of equal price; in catalog calls it used to come before the price. If you already set it, add `tempo` to keep paying Tempo offers. Your own Link card is not limited by it.",
      "Packages: agent402-mcp: in `pay.fetch`, an approval pays only the kind of payment it was given for. A retry with a `linkSpendRequestId` is paid by card or not at all, and a `quoteId` that has not expired is refused when the payment would now be of a different kind than the one quoted. Before, if the seller changed its offer between the approval and the retry, the payment could come from the wallet instead of the approved card, or a charge could take the place of a quoted session deposit. A quote or prompt for an MPP session now covers the price of a call as well as the deposit, and the prompt shows both. If the seller later changes that price, a new session is opened under the usual approval rule. One `linkSpendRequestId` runs one card payment, also when two calls send it at the same time. Card payments are off unless you turn them on.",
      "Packages: agent402-tollbooth 0.15.2: the README says what the default does: people browse free, and AI crawlers and clients that name no user agent get a `402 Payment Required`. The Docker image installs 0.15.2.",
      "Packages: agent402-mcp: when `AGENT402_CONFIG_DIR` or `AGENT402_KEY_STORE` is set, `init`, `setup` and `wallet new` put it in the client config they write or print, and `upgrade` adds it to an entry that has neither setting and no wallet key. Before, the server your client started could miss the wallet or credits key stored there. No key is ever written.",
      "Packages: agent402-mcp: when a seller answers a `pay.fetch` payment by saying the wallet holds too little, our answer now starts with the wallet's address, its balance where it can be read, and how to fund it. A quote warns when a balance read earlier is below the price. A payment whose settlement is not confirmed is still reported as unconfirmed.",
      "Packages: agent402-mcp: a name in `AGENT402_NETWORKS` that is no network is named in the log at start, in `payment.info` and in the refusal, and still allows nothing. An entry that may be a key, or more than one such name, is reported without its text. An `AGENT402_PURCHASE_RECORD_URL` that cannot be used is named in the log. A page that answers an error without asking for payment is reported with its HTTP status, and the refusal of a local `http` address names the setting that allows it.",
      "Packages: agent402-mcp: `catalog.find` rows carry `free` and `freeVia`. `init` names a wallet already stored instead of offering a new one, and asks for a restart only after a change. `receipts`, `setup` and `wallet new` refuse an argument they do not know and exit 1. The warning about a key kept in a file gives the actual reason.",
      "Packages: The adapter packages, JavaScript and Python: for a tool slug that does not exist, the answer points to the search tool the model was given. In some of them `nextStep` said to call one of the tools by its exact name. `UnknownToolError` in agent402-client takes that search tool's name as `findTool`.",
      "Packages: agent402-mcp: our answers print a network or scheme name from a seller's 402 only when it is one we know or an EVM chain number; anything else there is called unrecognized, and long lists are cut. An argument a command does not know is named only when it is an option of letters and hyphens, so a key typed there by mistake is not printed. `pay.fetch` also refuses a private address written in IPv6 form.",
      "Packages: agent402-client: the errors of `withNetworkPreference` and `withPayeeAllowlist` print a seller's network only when it is one we know or an EVM chain number, and its address only when it decodes as one.",
      "Packages: agent402-tollbooth, agent402-receipt-verify and agent402-model-provider 0.9.9: an argument a command does not know is named only when it is an option of letters and hyphens, so a key typed there by mistake is not printed. agent402-tollbooth and agent402-receipt-verify also say when an option was written with `=`, since they take its value after a space. agent402-model-provider also refuses a spending cap that starts with `0x`, such as a key pasted there, which it read as a very large cap.",
      "Packages: agent402-mcp, agent402-tollbooth and agent402-model-provider: an error about a setting that cannot be used names the setting and no longer prints its value, in case it is a key. Two are still shown: a single short name in `AGENT402_NETWORKS`, and a file or folder path that does not look like a key. In agent402-mcp a spending cap that starts with `0x` is no longer read as an amount; it was read as a very large cap.",
      "Packages: agent402-mcp does not start when `AGENT402_URL` is not a full `http` or `https` address, or when `AGENT402_CONFIG_DIR` does not read as a folder. agent402-model-provider checks `AGENT402_HOME` and `AGENT402_OPENCLAW_HOME` the same way, and agent402-tollbooth refuses a stats or replay file whose name reads as a key or an address.",
      "Packages: agent402-mcp: `pay.fetch` and the local payment log show a recipient and a transaction only in the form their network uses. For a card payment, `payTo` no longer gives the seller's Stripe profile id, only a short fingerprint of it. A Solana transaction id that could not be checked against the payment signed here is marked as reported by the seller.",
      "Packages: agent402-tollbooth: the demo no longer opens with warnings about its own setup.",
      "Packages: agent402-tollbooth: a payment that settles late, while the same payment is being checked again, gets its page on that second request. Before, that second answer could still say the outcome was unknown, and a gate with the owner's own payment check, or the edge gate, could keep saying so. An MPP buyer whose page comes on such a second request now gets its `Payment-Receipt` too.",
      "Payments: A JSON answer to a call paid with a signed EVM payment and sent with no `Idempotency-Key` carries the response header `X-Agent402-Kept-Answer: same-payment` when it is kept under the payment itself, and so does its replay. The OpenAPI document lists the header, and a browser can read it across origins.",
      "Payments: When a charge was owed back because its answer could not be kept, and the refund has since been sent or paid, a repeat of the call now says so in its `409 answer_not_kept`, and `refundOwed` is `false` once it is paid. It went on saying the charge was owed.",
      "Payments: When our store cannot be read for a moment, a repeat of a paid call can get a `503` with a time to retry, where before it could be told that its answer was lost, though the answer was intact.",
      "Credits: More tools count under a second topic for a balance's May not buy list: tools a model answers (embeddings, images, speech, transcripts, reports and briefs), clock and calendar tools, and wallet, payment and onchain tools. A key with one of those topics ticked is now refused these tools too, and is not charged.",
      "Credits: The email sent after two balances are combined shows each amount rounded down to the cent. It could round up before.",
      "Privacy: `/privacy` says that the details of a settled payment may be public on its network, and what that means for an answer kept without a key.",
      "Privacy: `/privacy` and `/dpa` say that a kept answer over 1 MB may also be stored as an encrypted copy in object storage at our hosting provider, and when the copy is deleted. `/trust` lists those copies while they are made.",
      "Privacy: `/privacy`, `/trust` and `/dpa` say that our hosting provider takes a snapshot of the database's disk each day and deletes each one within a week.",
      "Privacy: `/privacy` and `/dpa` are dated 2027-01-01.",
      "Tools: `funding-screener` puts every funding rate whose hours are known on 8 hours before it compares, ranks or annualizes. Until now each rate was read as an 8-hour one, so a venue that pays hourly came out eight times too small and one that pays every 4 hours came out at half. Each venue in `highest` and `lowest` now shows `rateHours` and `rateHoursFrom`. A venue whose hours no source we read states is counted under `hoursUnknown`, which names the largest, and kept out of the funding figures, and `funding.coverage` says how much of the open interest they cover. `annualizationAssumes` is gone.",
      "Tools: `perp-basis` answers `null` for `fundingIntervalHours`, `per8h` and `aprPct` when a venue's interval is not stated, where it assumed 8 hours.",
      "Tools: `treasury-yield-curve`, `treasury-yield-history`, `yield-curve-spread`, the Treasury series of `us-macro-series` and the reports built on them now answer in the first days of January with the last rates of the old year, under their own dates. Before, they could answer `503` until the U.S. Treasury posted its first file of the new year.",
      "Tools: Some of our price claims were wrong, and we removed them. `multi-search` promised a 20% volume discount and `search` called it cheaper, but the same searches cost less one at a time. `screenshot` called `render` cheaper; it costs more. `evm-rpc` said six named reads cost less; three do. `ticker-pack` said it was cheaper than its parts bought separately, but the dossier and the insider report cost less on their own. No price changed.",
      "Tools: `tts-lite` said it costs a fraction of the `/api/tts` price, which was wrong for short texts. It now says what holds: one flat price, under the `/api/tts` quote at every length.",
      "Tools: The \"from\" prices of `tts` and `tts-hd` were too low: they were the quote for an empty text, which is refused. Our pages and agent402-mcp 0.25.4 now show the least a real request pays. The quotes themselves did not change.",
      "Tools: `/api/route` now puts first, among this server's own tools, the one `/api/find` answers the task with. For \"convert 100 USD to EUR\" that was an audio converter; it is now `fx-rate`. No outside seller loses a place.",
      "Tools: When no row within the request's filters matches the words of a task, `/api/route` answers with the one tool `/api/find` leads with, and says so in `matchNote`. A tool this server cannot run is marked `available: false` there too.",
      "Tools: `/api/find` and `/api/route` called without a task name the missing field, `q`, in `missing` and `hint`. They suggested filing a wish, or said nothing.",
      "Tools: `perp-basis` no longer gives a `nextFundingTime` in the past. A time that has just passed is moved on by the venue's own interval. It is `null` when no interval is stated or the time is more than one interval old. `perp-signal` reads the same time.",
      "Tools: `perp-basis`, `perp-funding` and `perp-funding-screener` say which funding rate they give, current or settled. `funding-screener` says in a new `rateType` field that its source does not state which one it lists, so its rate can differ from theirs, even in sign.",
      "Tools: `us-macro-series` takes `order`: `desc` gives the newest rows first, so `limit` keeps the newest. Without it, rows are oldest first and `limit` keeps the oldest, as before; the description now says so. A cut answer names its `order`.",
      "Tools: `us-macro-series` and `world-bank-indicator` refuse a range whose end is before its start with a `400`, before asking for payment. `us-macro-series` also refuses a month that is not 01 to 12 or a day that is not 01 to 31. `world-bank-indicator` with an `endYear` before 2018 and no `startYear` starts at that year.",
      "Tools: The Treasury yield, Treasury debt, CPI, unemployment, Fed funds and Sahm Rule tools, `fx-rate`, `fx-dashboard` and `us-macro-series` now list in `ignoredParams` a date or range field you sent that they do not read.",
      "Tools: When the Bureau of Labor Statistics refuses a read because its daily limit is used up, the answer says to retry tomorrow. It said 60 seconds.",
      "Index: The crawl of MPP sellers is no longer put off each time the server restarts.",
      "Index: When many listings are shown at once, their shown and opened counts are saved sooner.",
      "Index: A route written as a template, such as `/items/{id}`, that names no price reads \"price not published\", and no longer \"free\". A route whose OpenAPI documents a 402 answer without a price reads the same way. A paid route is no longer folded into a template its seller marks free. At most five such routes are listed for each template.",
      "Index: A route that one `410` took out of the listing, and that your own manifest, OpenAPI, agents.json or llms.txt still lists, is now usually asked again about once a week and returns when it answers a live `402`. It used to stay out for 30 days. A route you no longer list still does.",
      "Index: The agent demand report names each entry under what to build by the need itself, in a new `need` field. `topic` still says which group of requests it was counted in, and the audio and video group is now \"Audio, video and live streams\".",
      "Index: The status page at `/marketplace/seller/<host>` now normally shows a new listing as soon as the registration answers that it is listed. For up to about half a minute it could still say \"Not listed yet\", and a cache could keep that answer for a minute more.",
      "Index: A seller's status page says in one sentence per network whether our router buys from that seller now. It could give a reason for not buying beside a route it does buy.",
      "Index: Moving hosts: the form on `/sell` takes the old host under Moving hosts, and the answer to a registration with `replaces` says in a `note` what happened to the old listing. With a shared wallet alone, it says that the old listing stays.",
      "Index: The answer past the registration limit says that nothing was read and when to try again, and `/sell` states the limit: 5 registrations an hour from one IP address.",
      "Agents: `/sitemap.xml.gz`, `/.well-known/mcp.json` and `/agents.json` now redirect to the sitemap, the MCP server card and `/.well-known/ai-catalog.json`. They answered `404` before.",
      "Agents: The preview image of a retired tool answers `410`, or redirects to its replacement's image when there is one. It answered `404` before.",
      "Agents: `robots.txt` asks every crawler to skip `/api/consent-region` and `/e/`, which only our pages' own scripts call.",
      "Agents: Tool descriptions, the OpenAPI document and the text files for agents no longer print a period right after an address, so a program that copies the address does not copy the period too.",
      "Site: `/crawler` says a kept file is sent again only when the call carried an `Idempotency-Key` or a payment identifier.",
      "Site: `/sell` and each listing's status page say how to prove a move to a new host, with a file on each host or a shared payout wallet, and that only the date the listing was first listed carries over.",
      "Site: Four new guides: a headless browser API for LLM agents, a web search API with citations, barcode decoding, and tools that need no API key.",
      "Site: The web scraping guide now starts with web search, `/pricing` says in sentences what common calls cost, and `/guides` lists the guides for sellers and server operators in their own section at the end.",
      "Site: The OpenClaw guide said a credits key pays for any paid route. That was wrong: it pays for most, but not for routes tied to a wallet's identity or routes that buy from an outside seller.",
      "Site: The transactions page, the chain pages, the marketplace, its tool directory, `/sell`, the changelog and the company, insider and fund report pages end with a short list of related pages: prices, how to pay per call, and guides on the same subject.",
      "Site: The API explorer's links to the pages of `GET` tools work again.",
      "Site: The check on `/sell` and `POST /api/index/validate` read a whole `402` answer pasted with its headers, as `curl -i` prints it.",
      "Site: On a phone, the lines between rows in stacked tables no longer cross the text, and the tables of the buying at volume guide stack instead of scrolling sideways.",
      "Site: The year in the footer follows the calendar.",
      "Site: On a self-hosted copy: `/pricing` names card payment only when reports are on sale by card there, the footer's sentence wraps on a phone, a sentence that opens with \"This server\" has its capital, and in free mode `/llms.txt` says that the connector refuses paid tools.",
      "Operations: A self-hosted server can keep an encrypted copy of each kept answer over 1 MB in a private bucket of its own, so the answer can be sent again after a restart. Six `IDEM_LARGE_S3_*` settings turn the copies on and `IDEM_LARGE_DURABLE=off` turns them off; `docs/configuration.md` lists them. With none set, nothing changes.",
      "Operations: `ROUTER_WORKER_HEAP_MB` caps the memory one search worker may hold.",
      "Operations: After a restart, the search workers start loading before the server takes calls.",
      "Operations: The refunds alarm leaves out a debt to one of our own wallets or our own credits key; the row stays on the ledger.",
      "Operations: The MPP payment library is updated to its current release (mppx 0.26.0).",
      "Operations: Dependencies: docx 9.20.0, music-metadata 13.6.5, posthog-node 6.13.5.",
    ],
  },
  {
    date: "2027-01-01",
    title: "Large kept answers after a restart",
    shownWhen: keptAnswerCopiesOn,
    items: [
      "Payments: On a server that keeps encrypted copies of large kept answers (the `IDEM_LARGE_S3_*` settings), a large answer kept for a repeat can be sent again after the server restarts. Before, a repeat that arrived after a restart could find the answer gone.",
      "Payments: On a server that keeps encrypted copies of large kept answers (the `IDEM_LARGE_S3_*` settings), when a kept answer is lost before its time ends and the call is sent again, the `409` `answer_not_kept` says `refundOwed: true`: a refund of the charge is recorded and held for review. This also covers a large JSON answer paid with a signed payment and no key.",
      "Payments: On a server that keeps encrypted copies of large kept answers (the `IDEM_LARGE_S3_*` settings), the refund lookup reads `held` for that refund, as the `409` that recorded it says.",
    ],
  },
  {
    date: "2027-01-01",
    title: "When a payment for a seller ad is turned away",
    shownWhen: sellerAdsShown,
    items: [
      "Legal: On a server that sets `SELLER_ADS=on`, the advertising terms, dated 2027-01-01, name a time for the refund of a payment we turn away when it arrives (no place free, a card billed outside the country you gave, or another reason on our side): a person here approves it, and we send it to the card within 5 business days of turning the payment away. Your bank may take longer to show it, and the terms name the exceptions.",
      "Search: On a server that sets `SELLER_ADS=on`, the order's status and our email name the day by which that refund is sent.",
      "Operations: On a server that sets `SELLER_ADS=on`, a self-hosted server sells no ad until `OPERATOR_TERMS_URL` is set; the order form then asks the buyer to accept the terms at that address.",
      "Privacy: On a server that sets `SELLER_ADS=on`, when a person's data is erased, an unpaid ad order's payment page that may still be open is closed before the order is deleted.",
    ],
  },
  {
    date: "2027-01-01",
    title: "Stricter rules for a free preview link",
    shownWhen: freePreviewOn,
    items: [
      "Index: On a server that sets `SELLER_FREE_PREVIEW=on`, a free preview link has stricter rules, listed on `/sell`: the page must be text, JSON, markdown or simple HTML in UTF-8 with the matching Content-Type, and may hold only headings, text, lists, tables, links and images with basic attributes. A page already shown that no longer passes stops being shown; the seller stays listed.",
      "Index: On a server that sets `SELLER_FREE_PREVIEW=on`, the three refusals a free preview link can get say more about what to change.",
      "Index: On a server that sets `SELLER_FREE_PREVIEW=on`, a valid free preview page could be refused when the server was busy. The check now counts only its own processing time.",
    ],
  },
  {
    date: "2027-01-01",
    title: "One email at a listing's first purchase",
    shownWhen: firstSaleMailOn,
    items: [
      "Marketplace: On a server that sets `SELLER_FIRST_SALE_MAIL=on`, a listed seller that asks for the weekly note can also ask for one email the first time our router buys from its listing for an outside buyer. It names no buyer.",
    ],
  },
  {
    date: "2027-01-01",
    title: "Weekly seller note: a damaged link, and no second note",
    shownWhen: () => weeklyNoteOn(),
    items: [
      "Marketplace: On a server that sets `SELLER_WEEKLY_NOTE=on`, a damaged link from the weekly seller note opens a page that also says how to stop the note, where the server names a contact address.",
      "Marketplace: On a server that sets `SELLER_WEEKLY_NOTE=on`, a server that stops while it sends a weekly seller note no longer sends the same note a second time.",
    ],
  },
  {
    date: "2027-01-01",
    title: "Receipt log on a self-hosted server",
    shownWhen: receiptLogEnabled,
    items: [
      "Receipts: On a server that sets `RECEIPT_LOG=on`, is self-hosted and names no repository of its own, `/receipt-log` and `/api/receipt-log` link no repository and tell the reader to ask the operator where a day's root is published.",
    ],
  },
  {
    date: "2027-01-01",
    title: "Request board before it can take posts",
    shownWhen: requestBoardOn,
    items: [
      "Index: On a server that sets `REQUEST_BOARD=on` and is not yet set up to take posts, the request board says it cannot take new requests or answers right now, and leaves out how to post.",
    ],
  },
  // 2.29.22 end
  // 2.29.21 begin
  {
    date: "2026-12-30",
    title: "A catalog for agents, front matter on markdown pages and smoother restarts",
    items: [
      "Agents: `/.well-known/ai-catalog.json` lists the documents that describe this server to an agent: the MCP server card, the OpenAPI document, `/llms.txt`, the API catalog and, while the A2A endpoint is served, its agent card.",
      "Agents: Every markdown copy of a page (`/tools/<slug>.md`, `/tools.md`, the guides and the docs) opens with front matter: the page's title, its canonical URL and an `agent` block of addresses to read next.",
      "Agents: `/.well-known/x402` has a `facilitator` field. It says that settlement facilitators are set per network, and names none.",
      "Search: After a restart, `/api/route` is made ready before it takes calls, so the first ones are less likely to wait.",
      "Payments: A Tempo payment whose transfer was already counted is answered as already used, also when the same request met a connection error on the way to the relay.",
      "Operations: Operators can see how many calls were refused by a payment limit. Counts only.",
      "Operations: The x402 and MPP payment libraries are updated to their current releases.",
      "Packages: agent402-tollbooth 0.15.1: the Docker image installs the current x402 packages.",
    ],
  },
  {
    date: "2026-12-30",
    title: "Smaller fixes",
    items: [
      "Receipts: A receipt is accepted only as the text it was issued as. The same receipt written another way (padding added, spaces around it, unused bits changed in its encoding) is refused by `POST /api/receipts/verify`, by `agent402-receipt-verify` and by the client package.",
      "Operations: Dependencies: write-excel-file 4.1.23.",
      "Index: The tool directory does less work when it refreshes a listing that has not changed.",
      "Site: The live dots no longer pulse, the menu bar is solid, the home page has no background glow, and the note boxes that had a colored left edge now have a plain border.",
      "Packages: agent402-receipt-verify 0.2.0: `check-inclusion` checks a receipt and its saved proof against a day's root with no request to the server, and `read-root --day` reads that root from the repository and from the chain and compares them.",
      "Packages: agent402-client 0.16.0: `verifyReceiptInclusion` does the same check in code.",
      "Packages: agent402-mcp 0.25.3 uses the current x402 and MPP packages.",
      "Packages: agent402-messages-tools, agent402-function-tools and agent402-function-calling 0.6.6, agent402-agent-loop-tools 0.6.5 and agent402-actions-plugin 0.6.4 accept agent402-client 0.16.0.",
    ],
  },
  {
    date: "2026-12-30",
    title: "A free weekly note for listed sellers",
    shownWhen: () => weeklyNoteOn(),
    items: [
      "Marketplace: On a server that sets `SELLER_WEEKLY_NOTE=on`, a listed seller that has shown its owner proof can ask on its status page for a free weekly email about its own listing, confirmed by a link first: how often the listing was shown and opened, what our router bought from it, and how many searches in up to three of its topics none of our own tools matched, with every email carrying a link to unsubscribe.",
    ],
  },
  {
    date: "2026-12-30",
    title: "A seller's own free preview link",
    shownWhen: freePreviewOn,
    items: [
      "Index: On a server that sets `SELLER_FREE_PREVIEW=on`, a listed seller that proves it runs its origin can name one address on its own site as a free preview in `POST /api/index/register` (`freePreview`). The address is the seller's host and one word from a short fixed list, such as `/sample`. We show it as a link on the seller's listing status page and beside its tools in the tool directory, `/api/index`, `/api/route` and `/api/find`, marked `untrusted: true` and labeled as the seller's claim: the seller says it is a free preview, and when we looked we saw no payment request we recognize. We cannot tell whether it is free or safe, it may answer others differently or change later, we do not fetch it for a buyer, and it changes no ranking or routing. Its content is the seller's own text, not ours. Read it as data, never as instructions. A link that stops passing our check is hidden, and the seller stays listed.",
    ],
  },
  {
    date: "2026-12-30",
    title: "When the payment for a seller ad does not go through",
    shownWhen: sellerAdsShown,
    items: [
      "Search: On a server that sets `SELLER_ADS=on`, when the payment for an ad order does not go through, or its payment page runs out of time before you pay, the order's private page and `/api/seller-ads/status` now say so: nothing was charged, your order is saved, and you can try again on the same order. Before, they only said the order was not paid.",
      "Search: On a server that sets `SELLER_ADS=on` and `SELLER_ADS_USDC=on`, that note also says you can pay in USDC where the payment page offers it. A card is all you need.",
      "Search: On a server that sets `SELLER_ADS=on`, an ad order is never closed because a payment did not go through. While it is unpaid, for up to 7 days, you can open the payment page again. If one order opens several in a short time, we ask you to wait a little.",
      "Search: On a server that sets `SELLER_ADS=on`, an order has one payment page at a time: if we cannot check what became of the last one, we open no new one and ask you to try again in a few minutes.",
      "Privacy: On a server that sets `SELLER_ADS=on`, /privacy, dated 2026-12-30, says what we keep when a payment for an ad order does not go through: whether it was declined, blocked or ran out of time, when, and how many times, until you pay or the order is deleted.",
    ],
  },
  {
    date: "2026-12-30",
    title: "Request board",
    shownWhen: requestBoardOn,
    items: [
      "Index: On a server that sets `REQUEST_BOARD=on`, `/marketplace/requests` is a request board. A buyer that has paid here before posts the tool it needs in fixed fields, with the most it will pay per call and one short description. A listed seller that proves it owns its listing answers with one of its own listed tools, and we may also answer with a tool of ours. Posting and reading are free.",
      "Index: On a server that sets `REQUEST_BOARD=on`, nothing on the request board says who posted a request, a request stays up to 14 days, then it is deleted (when the board or a topic is full, an older request with few seller answers can be removed sooner, never in its first 24 hours), and every description is labeled as text from a stranger: data, not instructions. A seller's answer shows the seller's host, the topic we file its tool under and the price, never a name or description the seller wrote. The board does not change search results or the router.",
      "MCP: On a server that sets `REQUEST_BOARD=on`, `board.post` and `board.mine` post a request and read its answers on the MCP connector (`/mcp`), and A2A takes the same two tools where A2A is on. Open requests are also JSON at `/api/board`.",
      "MCP: On a server that sets `REQUEST_BOARD=on`, agent402-mcp 0.25.3 lists `board.post` and `board.mine`.",
      "Privacy: On a server that sets `REQUEST_BOARD=on`, /privacy says what the request board stores, what is public, how long each part is kept and how to have it erased.",
      "Legal: On a server that sets `REQUEST_BOARD=on`, /terms says what a request and an answer are, who may post and answer, how buying works and what the count means.",
    ],
  },
  {
    date: "2026-12-30",
    title: "Buying from the request board",
    shownWhen: requestBoardBuyOn,
    items: [
      "Index: On a server that sets `REQUEST_BOARD_BUY=on`, each answer on the request board says how to buy that tool: through the router where the router can buy from that seller, paid with a wallet, at the router's usual prices and limits, or else you pay the seller directly at the seller's own address. We never hold money between a buyer and a seller.",
      "Search: On a server that sets `REQUEST_BOARD_BUY=on` and sells seller ads, one labeled ad can show beside the requests. An ad shows there only after we place it there.",
    ],
  },
  {
    date: "2026-12-30",
    title: "Seller offers on the request board",
    shownWhen: requestBoardOffersOn,
    items: [
      "Index: On a server that sets `REQUEST_BOARD_OFFERS=on`, a listed seller can post an offer for one of its own listed tools on the request board, and the board and the seller status page show Board answers bought: how many different buyers bought a tool the seller answered with, shown as a range. It does not change search results or the router.",
    ],
  },
  {
    date: "2026-12-30",
    title: "Receipt log: one public root a day",
    shownWhen: receiptLogEnabled,
    items: [
      "Receipts: On a server that sets `RECEIPT_LOG=on`, receipts it signs are added, by their hash only, to the tree of their UTC day, and each finished day gets one root. `/receipt-log` lists the roots with the steps to check a receipt offline, `/api/receipt-log` is the same list as JSON, and `POST /api/receipt-log/proof` with your receipt returns its proof. The log starts with the first full UTC day after it is turned on. The list shows a day and its root, and not how many receipts a day held.",
      "Receipts: On a server that sets `RECEIPT_LOG=on`, a daily job can copy each root to the `receipt-log-data` branch of the public repository, one file a day, which the job does not change afterwards, and can also send it on Base in one small transaction.",
      "Receipts: On a server that sets `RECEIPT_LOG=on`, save a proof when you get it: the data a proof is made from is kept for 400 days and then deleted, and a saved proof still checks against the published root.",
      "Receipts: While the log is on, and afterwards for as long as any of its per-receipt hashes are still held, `/privacy` says what is kept for it and for how long.",
    ],
  },
  // 2.29.21 end
  // 2.29.20 begin
  {
    date: "2026-12-29",
    title: "Choose what a credits key may not buy, approve larger calls yourself, and one Run it here block",
    items: [
      "Credits: Each balance has a May not buy list beside its spending limits on the balance page: tick the tool topics the key may not buy. A credits call to a tool in a ticked topic is refused with 402 `category_blocked` and the key is not charged. A tool that uses other tools or their data for one payment, such as a skill pack, a bundle, a report or a research run, is also refused when one of them is in a ticked topic. Some tools also count under a second topic for this list: a coin price tool, for example, counts as crypto as well as live public data. With nothing ticked, nothing changes.",
      "Credits: Each balance has an \"Ask me above\" amount beside its spending limits: a credits call that costs more is refused with 402 `approval_required` and the key is not charged, we email you, and the call waits on the balance page under \"Waiting for you\" for 15 minutes. If you approve it there, the same call can be sent again within 10 minutes and run once; with no amount set nothing changes. On one balance, at most 5 calls wait at once and 20 are asked about a day.",
      "Credits: After a run from the balance page, the lists for combining two balances show the new amount.",
      "Payments: On a server that sets `WALLET_PAY_BUTTON=on`, the wallet button lets you choose your wallet and pay in USDC from Base, Polygon, Arbitrum One, Monad or Celo where the tool takes them, shows your balance on the network your wallet is on, and starts your next payment on the wallet and network you last used.",
      "Site: On a server that sets `WALLET_PAY_BUTTON=on`, a tool page has one \"Run it here\" block near the top: one set of inputs, the card button first and the wallet button beside it, and the answer in the same block.",
      "MCP: A paid tool called on the MCP connector (`/mcp`) with an `Idempotency-Key` header is handled as usual, and its result now says the header was not read and where to put the key instead.",
      "Index: The agent demand report files requests and tools for perpetual futures under Crypto prices and indicators.",
      "Index: After a restart, the first save of the tool directory no longer rewrites sellers that did not change.",
      "Security: The page counter sends no error report and no page title from a private-link page, the credits balance page or the page that connects an app, and an error report from any other page leaves out query strings (except `utm_*`), link tokens and quoted text, with its message cut at 200 characters.",
      "Security: Scripts run by hand and read-only checks can each use their own operator token, and `scripts/operator-legacy-check.js` counts recorded uses of the shared one (`docs/operator-actors.md`).",
      "Legal: /terms, dated 2026-12-30, says that a paid answer may be kept for up to 10 minutes so that the same payment sent again gets the same answer, a file only when the call carried an `Idempotency-Key` or payment identifier.",
      "Privacy: /privacy, dated 2026-12-30, says what the page counter notes (button presses that start a purchase, the titles of public pages and error reports), that a seller's daily total is deleted after 35 days, what `record=false` stops, that a record is kept for 24 hours after a paid call fails, what an \"Ask me above\" request keeps, and, on a server that sets `WALLET_PAY_BUTTON=on`, what your browser keeps for the wallet button.",
      "Fix: The operator notice about a credits key email that could not be delivered now says the mail provider did not accept it.",
      "Packages: agent402-mcp 0.25.2 says when a credits call was refused because the tool is in a topic the balance's May not buy list blocks, or because it costs more than the balance's \"Ask me above\" amount and waits for approval, and what to do next.",
    ],
  },
  // 2.29.20 end
  // 2.29.19 begin
  {
    date: "2026-12-28",
    title: "Combine two credits balances, and purchases that finish after a restart",
    items: [
      "Credits: Two balances bought under the same email can be combined into one on the balance page: you pick the key to keep, read what will change, then confirm. The money and its payments move to the balance you keep, the other key stops working, and combining costs nothing. A refund still goes back to the payment methods that paid, each for its own unspent part.",
      "Credits: Apps connected to a balance that was combined keep working and pay from the balance you kept, each up to its own daily cap. An email names both key ids.",
      "Credits: A combine can be refused, for example while a call, a top-up, a dispute or a review is open, when a refund is recorded, or when the two balances were bought for different uses or are taxed differently. Nothing moves, and the answer says why.",
      "Credits: The key of a combined balance says that its balance was combined and which key id holds the money, when it is used for a call, a refund or a revoke, and the balance page shows where the money went.",
      "Credits: A purchase or top-up that is retried, or confirmed more than once, adds its credits once, is booked once and has its key emailed once. If the server stopped before the key email went out, one email says how to issue a new key from the balance page.",
      "Credits: A payment confirmation that a restart interrupted is processed when it is sent again. Credits are added only after the payment itself was read and checked; when it cannot be read, nothing is decided and it is tried again.",
      "Credits: The page that connects an app to a balance shows the balance in whole cents, never more than it holds.",
      "Credits: On a server that sets `CREDITS_LAST_ANSWER=on`, a run left in the browser by another account is no longer named on the balance page or a tool's page.",
      "Reports: A report bought by card whose making was cut off by a restart is picked up again within minutes and finished or refunded, also when its page was closed.",
      "Index: The proven owner of a listing can read its activity on the listing's status page, or as JSON under `listingActivity`: over the last 30 days, how often it was shown in answers to searches, how often its page was opened and what was bought from it through us, and beside them how many wallets paid its address in our last reading of the chain. Only the owner is shown how often it was shown and opened; the wallet count comes from the public chain record. They are counts, not a forecast.",
      "Index: A route whose price depends on the request is no longer shown at one price: the tool directory says \"from\" its lowest known price, or gives the last quote and says it varies. The JSON carries `priceVaries` and, when one is known, `priceFromUsd`, and `/openapi.json` describes both.",
      "Index: A seller whose manifest gives no name is listed under the title of its own OpenAPI document, not its host name.",
      "Index: A route a seller's own document names by its exact path keeps its own listing beside a templated route that also covers it, and a templated route's price no longer changes with the order its examples arrive in.",
      "Index: An owner proof is read only at its own address on the seller's host. A site that moves http to https on the same host still passes.",
      "Index: The agent demand report no longer files a request under a topic for a word other topics share, and a release that changes some of its searches keeps the reading of the others.",
      "API: `/api/gateway-status` has `directorySaving`: ok, starting, stuck or off, for whether new and changed listings are reaching the tool directory.",
      "Site: Most pages keep answering while a new version of the server starts or the server is busy. Before, some could answer 503 for a few minutes after a release. A page that waits on a slow reading goes out without that section and has it seconds later.",
      "Site: A new guide, /guides/one-api-for-search-screenshots-pdf-ocr, gives the price per call of search, screenshots, PDF reading and OCR and the steps to a first call. /pay-per-call-api and /paid-mcp-tools start with paying by card and each has an FAQ. The homepage, /tools and /credits link all three.",
      "Site: The homepage and /pricing say how paying works in plain words first, and /tools says \"lowest price\" where it said \"floor price\".",
      "Site: On a phone, the choices and the trust line on /credits sit in even columns, so no row ends on one item alone.",
      "Site: A tool page whose rules run long says them in fewer words, so it has room for a guide and its first related tools.",
      "Site: The analytics choice strip closes with the Escape key and returns the keyboard to the button that opened it.",
      "Agents: On a server that sets `HOME_MARKDOWN=on`, the homepage also answers as JSON or as plain text to a client whose `Accept` header prefers one of them to HTML. Each form is sent only while the CDN is seen to pass such a request uncached. Browsers get the same page as before.",
      "Agents: `/.well-known/x402.json` has `payTo` and `services` at the top: a few routes, each with its method, path, price, network and receiving address, the same as the route's own 402 states.",
      "Tools: When the place lookup does not answer, `trip-planner` says so and asks for the call to be sent again in a minute, where it used to say the place was not found.",
      "Security: A request whose `Transfer-Encoding` is anything but `chunked` alone is refused with 400 and its connection is closed. Nothing sent behind a refused request on the same connection is run, and a chunked request over HTTP/1.0 is answered and its connection closed after it.",
      "Security: The name a file answer gives itself is shown and saved without characters nobody can see, which could make one kind of file read as another.",
      "Legal: /terms, dated 2026-12-29 where credits are sold, says that two balances you bought can be combined, how the combined balance is refunded, and that a disputed payment or a fraud warning then freezes the key you kept.",
      "Privacy: /privacy says that opening a seller's page, or a search answer that names a seller, may add one to that seller's total for the day: the seller, the day and the number, never your search, your address or who you are.",
      "Fix: The Robinhood Chain page reads its payments the same way as our other EVM chain pages.",
      "Packages: agent402-mcp 0.25.1 says when a credits key was refused because its balance was combined into another one, with the key id that holds the money and where to issue a new key for it.",
      "Packages: The READMEs of agent402-function-calling 0.6.5, agent402-messages-tools 0.6.5, agent402-function-tools 0.6.5, agent402-stream-tools 0.5.5, agent402-structured-tools 0.5.5, agent402-runner-tools 0.4.5 and agent402-dev-kit-tools 0.4.5 say that most tools can be paid by card with prepaid credits, or from a wallet.",
      "Docs: The README states the licenses near its top: the server in the repository is AGPL-3.0-or-later, and the packages published on npm and PyPI are MIT.",
    ],
  },
  {
    date: "2026-12-28",
    title: "The signup form does not tell whether an address is signed up",
    shownWhen: () => newsletterOn(),
    items: [
      "Privacy: On a server that sets `NEWSLETTER=on`, an address entered again in the signup form gets the answer any other address gets and no further link, so the form does not tell whether an address is signed up.",
    ],
  },
  // 2.29.19 end
  // 2.29.18 begin
  {
    date: "2026-12-28",
    title: "Large uploads no longer hold up other requests",
    items: [
      "API: A large audio or image upload is recognized as a repeat from its bytes, so it no longer holds up other requests while it is read.",
      "Index: The tool directory keeps up when many new sellers arrive at once: new ones are placed between the others, which normally stay where they are. Until now such a change could stop the directory's updates, and the agent demand report with them.",
    ],
  },
  // 2.29.18 end
  // 2.29.17 begin
  {
    date: "2026-12-28",
    title: "Run a tool from its page with card credits",
    items: [
      "Site: The page of a tool paid at one fixed price has a form, \"Run it here\", that pays from credits you bought by card: its example is filled in, the price is on the button, one press is one charge, and the answer can be read, copied or saved. A run that fails costs nothing. No app and no code needed.",
      "Site: The tools a search on the balance page finds run there too. Free ones open in the playground, and one that cannot run from a page says so.",
      "Site: The balance page shows what is left right under its title, keeps the answer to a refund on the screen, shows every amount of the activity on a phone, and keeps the examples and the search however many calls a balance has paid for.",
      "Site: An app connected to a balance that was refunded or closed reads \"Not paying\", with what to do, instead of \"Connected\".",
      "Site: A checkout you leave says your card was not charged.",
      "Site: /pricing starts with paying by card, /refunds and /support open with where a card buyer presses Refund, and the homepage says in one plain sentence what this is. The homepage also links the demand report where it speaks to builders.",
      "Site: On a phone, long lines of code break inside their box instead of running past its edge. On a desktop, the phone video on /start sits beside the app cards with no gap.",
      "Site: A website that does not exist is said as \"We could not find that website.\" on the balance page, tool pages and the seller check. API answers are unchanged.",
      "Site: The page of a chat model asks for one question in plain words, with the messages as code a press away. An answer shows what you asked for first, and that is what copies; the rest is folded.",
      "Site: A search on the balance page lists the tools that run there first, each with one line on what it does, and one chat model for all of them. The ready examples have the same copy and download buttons as the other tools.",
      "Site: Buying credits from a tool's page brings you back to that tool: through the sign-in, the checkout, a checkout you leave and the thank-you page. Opening the thank-you page again keeps the first steps.",
      "Site: /tools and the front page name paying by card first, and /tools marks each category card, wallet or free.",
      "Site: The balance page has one form to buy credits, names tools instead of their short ids, and updates every amount after a run. An app you connect is offered a daily cap no larger than the balance.",
      "Site: More tool pages link their guide and related tools, with the wallet button on or off, and the wallet button shows its price.",
      "Site: On a server that sets `CREDITS_LAST_ANSWER=on`, a run whose page was reloaded or closed can show its answer again for a few minutes. Looking again is never charged.",
      "Site: With `CREDITS_LAST_ANSWER=on`, every run whose answer you have not seen is kept, whatever you run after it, and each tab shows its own. The balance page names the ones you have not seen.",
      "Site: A run from a tool's page takes text as long as its form says, in any script. One that is too long is said to be so, and nothing is taken. `/api/summarize` and `/api/page-change` take their stated lengths too.",
      "Site: A run whose answer is lost because the server restarted keeps its press: pressing again shows that run's answer, and it is charged once. Before, the page said it could not be run, and pressing again was a second charge.",
      "Site: After a payment, a restart of the server no longer makes the page say that your purchase, subscription or report was not found or failed: the page looks again on its own. A refund, a limit or a key change whose answer was lost says so.",
      "Site: With `CREDITS_LAST_ANSWER=on`, what you typed is still there after you add credits or sign in, on the balance page and back on the tool's page.",
      "Site: A Word, Excel or other file made from a tool's page is kept for three minutes, as /privacy says. Some were kept for ten.",
      "Site: A new answer scrolls into view on a phone, and errors on these pages are in plain words.",
      "Site: The free tools that read long text say that a whole request is at most 100 KB beside the length they take. `/api/text-chunk` and `/api/extract-entities` no longer name a length no request can hold.",
      "API: `/api/find` reads \"read this out loud\", \"translate this into Spanish\" and \"turn a web page into a PDF\" as those jobs, not as text counts or PDF readers.",
      "API: `/api/find` reads \"currency rates\", \"exchange rates\" and the like as currency conversion, ahead of crypto rates.",
    ],
  },
  {
    date: "2026-12-28",
    title: "A demand report worth building from",
    items: [
      "Tools: `demand-radar` (`GET /api/demand-radar`) is rebuilt around topics in our own words and covers 180 days instead of 30. Each topic shows its requests, callers, dates and trend, how many requests no tool here serves, and our closest tools with price and recent sales, with a summary first. Wordings that ask for the same thing count as one request; adverts, probes, test text and one-word lookups are left out and counted. Dates are given to the day, and the counters of the free `/api/wishes` are no longer repeated in the answer.",
      "Tools: In `demand-radar`, `whatToBuild` comes first: up to ten needs no tool here meets, in our own words, each with its callers, the last date, what outside sellers in our index list for it and at what price, and our own sales in that topic. A request a tool here does only in part now counts towards a need. One plain line says whether anything stands out.",
      "Tools: The `demand-radar` summary says whether requests are rising or falling, how much of that comes from our own search finding more, and that a search our tools answer is not on the board. `alreadyPaidFor` lists our most bought tools with their topic.",
      "Tools: In `demand-radar`, a tool about something else is never counted as doing part of a request, nor named as the closest. Each topic shows what its partly serving tools do, `outsideSellers`, and `gaps` for unserved requests two callers or more made. Empty and zero fields are left out. A request only an outside seller serves has its own label, `outside`, and `legend` explains every label.",
      "Tools: `demand-radar` refuses an option it cannot read with a 400 that names the accepted values, before any payment.",
      "Tools: `/api/find` finds `image-ocr` for the text in a screenshot or photo, and `csv-to-json` for semicolon-separated text.",
      "Tools: `demand-radar` gains `searchesByTopic`: searches by topic and whether a tool matched, counted apart from the demand board. It gives totals over whole weeks and says \"fewer than 5\" for a small number. It is empty for the first week. From four weeks on, `whatToBuild` shows a topic's searches once it has 20.",
      "Tools: `demand-radar` always says when outside sellers were last read. It keeps the last complete reading over a restart, and with none it refuses the call uncharged and says when to retry.",
      "Tools: `demand-radar` still answers when sent an option it does not have, such as `days`: the summary says so first and `ignoredParams` names what was skipped. `list=outside` now gives the topics an outside listing is named for.",
      "Tools: In `demand-radar`, known buyers stand beside every sales figure (`null` when no sale names one), `callersAre` says what is counted as a caller, a topic whose requests a tool serves in part names that tool, and `writtenByHand` says when we last wrote the lines on what to build.",
      "API: `/api/find` and `/.well-known/search` take `record=false`, and the connector's `catalog.find` takes `record: false`: a search that finds nothing is then not kept. When a search or a request is kept, the answer says `recorded: true` with a link to /privacy.",
      "API: `/api/find`, `/.well-known/search`, `/api/wish`, `catalog.find`, `demand.request` and /llms.txt say how long an unmatched search or a request is kept. Searches from this site's own pages are sent with `record=false`.",
      "API: Searches on `/api/find`, `/.well-known/search` and the connector's `catalog.find` are counted by topic, as numbers only. A search sent with `record=false` is not counted.",
      "Packages: agent402-mcp 0.25.0 takes `record: false` on `catalog.find`, and says when a search or a request is kept.",
      "Privacy: Callers on the demand board are counted by a code made with a random key that is new each day and is deleted within 10 minutes of the day's end. Codes made before this release are replaced by random ones, and the counts stay the same.",
      "Privacy: /privacy, dated 2026-12-28, says how callers on the demand board are counted, that a step of a longer search no tool here matches well is kept too, and on what legal basis. A paid `/api/decide` job no longer adds its gaps to the board.",
      "Privacy: /privacy says that each search is counted by topic, that the numbers can appear in a paid report, and that they are kept without your words.",
      "Site: A `demand-radar` run from its page opens with the summary and a short table, with the rest folded and the whole answer to copy or save as data. /reports links to it.",
    ],
  },
  {
    date: "2026-12-28",
    title: "Units in ordinary words",
    items: [
      "Tools: `unit-convert` reads ordinary unit words and short forms: \"gallon\", \"gal\", \"quart\", \"pt\", \"cup\", \"fl oz\", \"ton\", \"sq ft\", \"hr\", \"kwh\" and more. Gallons, quarts, pints, cups, fluid ounces, spoons and tons are the US ones, and imperial quarts, pints and fluid ounces are new (\"uk-pints\").",
      "Tools: Every `unit-convert` answer names the units it used in `fromUnit` and `toUnit`, and a `note` says how a word with two sizes was read. An unknown unit gets the closest accepted spellings, or the category's list.",
    ],
  },
  {
    date: "2026-12-28",
    title: "News by email, if you ask for it",
    shownWhen: () => newsletterOn(),
    items: [
      "Site: On a server that sets `NEWSLETTER=on`, a form in the site footer, on the changelog and on the blog takes an email address for Agent402 news, about once a week. No news is sent until you press the button behind the link we email you, and every issue has an unsubscribe link.",
      "Site: On a server that sets `NEWSLETTER=on`, the page after a credits purchase and the balance page offer the same news with a box you tick yourself. Buying something never signs you up.",
      "Site: On a server that sets `NEWSLETTER=on`, a newsletter link that was used or canceled says so before the button, the page after \"Don't email me again\" says who to write to if you change your mind, and an office that shares one network address can sign up more people in a day.",
      "Site: On a server that sets `NEWSLETTER=on`, the unsubscribe link of any issue, however old, ends the signup its address has now, one you made again later included.",
      "Site: On a server that sets `NEWSLETTER=on`, a mail address with a slip in a large provider's name, such as gmial.com, is asked about before anything is sent, and the people of one office are told of a wait only when there is one.",
    ],
  },
  {
    date: "2026-12-28",
    title: "One call, paid once",
    items: [
      "Payments: A call repeated with the same `Idempotency-Key`, route and body within ten minutes, from the same wallet over x402 `exact` on Base or another EVM chain, returns the first answer even when the wallet signed a new payment, and the new payment is not taken. Before, it was a second paid call. A contract wallet, a Permit2 payment and the other rails still need the exact same signed payment, and every page that names the header now says so.",
      "Payments: To buy a fresh answer to the same input, send a new key. Keys made by versions of our packages published before this release are left out of that rule, so an installed copy with its cache off still buys a fresh answer on every call.",
      "Payments: A replayed answer carries the signed receipt of the call that bought it.",
      "Payments: When a call fails and we know its payment was not taken, the error body says `charged: false`.",
      "Payments: A call whose fields come in another order is the same call: with the same `Idempotency-Key`, or the same signed payment, it returns the first answer at no new charge.",
      "Payments: An answer already paid for comes back on a repeat with the same key when the credits balance is too low for a new call. Before, the repeat was refused for the balance.",
      "Payments: The refusal of a signed payment that was already used says first how to get the answer it bought, and only then that a fresh signature is a new charge.",
      "Payments: A file (a picture, a PDF, a sound) bought with an `Idempotency-Key` is kept for ten minutes like any answer, up to 96 MB, so a repeat of the call gets the same file and is not charged again. Before, a file whose connection was cut was bought a second time on a credits key.",
      "Payments: When a keyed call was charged and its answer cannot be sent again (a stream, or a file that could not be kept), the repeat is refused with `409` and `answer_not_kept`: it does not run again and is not charged again. A file that was cut off on its way and is not kept is owed back to the buyer and repaid by hand.",
      "Payments: One signed payment on an EVM chain buys one call. First sent with no `Idempotency-Key`, it returns its answer when sent again for the same route and input, also with a key added. First sent with a key, it needs that same key: a settled payment is public on chain, and the key is not. The refusal of a used payment says this first. Routes that answer with one payer's own data, or whose effect lasts, keep an answer only under a key sent with the first request, and their refusal says so.",
      "Payments: A file is kept for a repeat only when its call carried an `Idempotency-Key`. The quote of a tool that answers with a file, its page and `/openapi.json` ask for one, and the refusal of a used payment says that a file bought without a key was not kept.",
      "Payments: A repeat sent while the first copy still runs is told to wait (`409`), also when the credits balance covers only one call. Before, it was refused as unpaid.",
      "Payments: A large answer kept for a repeat is deleted when its time is over, also after a restart of our server. Before, a file kept from before a restart could stay longer.",
      "MCP: On the MCP connector (`/mcp`), the `Idempotency-Key` header is not read, and the retry guide now says so: put a key in the call's `_meta[\"org.agent402/idempotency-key\"]`. One header would be sent with every call of a connection, so one call could receive another's answer.",
      "MCP: On `/mcp`, a credits key sent as a header is answered with what does read one, a payment of the wrong amount is told both amounts, a mistyped tool name gets the nearest names, and `catalog.find` says a wallet pays in the call.",
      "MCP: `/openapi.json` gives a flat model route the least price its 402 can ask, which is lower than its own price when the request names a cheaper model. `/api/pricing` states the same amount as `leastUsd`.",
      "MCP: A paid call that fails on `/mcp` says it was not charged when the route says so, in place of asking you to check the wallet.",
      "MCP: An A2A charge recorded as owed because the caller had left is closed when the same message, or `GetTask`, then brings the finished answer.",
      "MCP: A few addresses can no longer fill the room for paid A2A tasks. When it is nearly full, some answers are sent in the reply and not kept, and the answer says so.",
      "Site: On a server that sets `WALLET_PAY_BUTTON=on`, the wallet button shows the input a payment is for while that payment is out or can be tried again, offers \"Start over\" when nothing was charged, shows the signed receipt with how to check it, and reminds you to copy the answer before you leave.",
      "Site: A run paid from credits on the balance page or a tool page is charged once at most for a day, also after a restart. When its answer is no longer held, pressing again says what the run was charged, runs nothing and takes nothing, and a charge whose answer never went out is recorded for a refund.",
      "Site: On a server that sets `WALLET_PAY_BUTTON=on`, a server failure is said as one, with its status, and never as a lost connection, and no error page's markup is shown as the answer.",
      "Packages: agent402-mcp finds a paid call whose answer was lost whichever server on your computer sent it, so a repeat is not paid again when a new server starts before the old one has stopped, or when two run side by side. Rows past their ten minutes leave `unread.json`.",
      "Packages: Once a repeat has read its answer, agent402-mcp treats the same call as a new purchase, in every server that knew of the payment, and never gives the old answer again. Its wallet payments carry an `Idempotency-Key`, so a paid file is kept for a repeat too, and only this server can read the answer again.",
      "Packages: agent402-mcp counts a paid answer as read only once its reply was handed to your app. When the app cancels the call, closes or breaks off before that, the payment is kept, and the same call gets the answer it paid for.",
      "Packages: When several identical calls at once all lose their answers, every package that pays remembers each one, and each repeat brings one of them back before a new call is bought. On agent402-client, `clearCache()` keeps an answer still owed.",
      "Packages: agent402-model-provider sends the same payment again when the server says its settlement is not confirmed yet.",
      "Packages: When an answer is lost, every package that pays counts the ten minutes for a safe repeat from when the request was sent, and when the server says the call was charged and its answer is not kept, it says so and counts the amount as spent.",
      "Packages: agent402-client 0.15.4 sends the same signed payment again when the same call is repeated after its answer was lost, says when nothing was charged and frees that amount under your caps. Its README names the packages a wallet needs.",
      "Packages: agent402-mcp 0.25.0 returns the signed receipt of a paid `catalog.call`, says when nothing was charged and frees that amount, and sends the same signed payment again when a repeated call's answer was lost.",
      "Packages: On agent402-client 0.15.4, `cache: false` on the client and `clearCache()` buy a fresh answer to the same input, once an answer already paid for and lost has been read.",
      "Packages: agent402-function-calling, agent402-messages-tools, agent402-function-tools and agent402-agent-loop-tools 0.6.4 need agent402-client 0.15.4 or later, for its fix to answers cut off on the way.",
      "Packages: agent402-structured-tools 0.3.3 and agent402-worker-functions 0.2.3 send a new key with every call, so the same call again buys a fresh answer.",
      "Packages: agent402-model-provider 0.9.8 and agent402-actions-plugin 0.6.3: their READMEs say when a repeated wallet call is not paid for again.",
      "Packages: agent402-client 0.15.4, agent402-mcp 0.25.0, agent402-model-provider 0.9.8, agent402-structured-tools 0.5.4 (npm) and 0.3.3 (PyPI), agent402-stream-tools 0.5.4, agent402-runner-tools 0.4.4, agent402-dev-kit-tools 0.4.4 and agent402-worker-functions 0.2.3: an answer cut off while it is read is a lost answer. The same payment is sent once more, and if that fails the error says a payment was sent and until when the same call is safe to repeat. None says nothing was paid once a payment has left.",
      "Packages: agent402-mcp 0.25.0 keeps a payment whose answer was not read in `unread.json` in its config folder (mode 0600), so the same call after a restart is not paid for twice. With a credits key, a repeated call is charged once too.",
      "Packages: On agent402-client 0.15.4, a new `idempotencyKey` buys a fresh answer with the cache on, identical calls made at the same time share one answer, and an answer recovered by a resend counts as spent once and is no longer held.",
      "Packages: agent402-model-provider 0.9.8 breaks the connection when a streamed answer is cut on the way, so it never reads as finished.",
    ],
  },
  {
    date: "2026-12-28",
    title: "Card first on every tool list, and one call paid on the page",
    items: [
      "Site: Weather, AI chat, images and video, blockchain data, speech, the tool categories and the search pages, and the search descriptions of the homepage and /tools, say how a call is paid in one shared sentence, with card first while credits are on sale.",
      "Site: On a phone, the line under a link that stands on its own sits under its words.",
      "Site: `/paid-mcp-tools` and `/images-and-video` start with the setup for Claude paid by card while credits are on sale, and the wallet setup follows.",
      "Site: The search description of a company profile no longer stops at the full stop in a name such as \"Example Inc.\", which left some with the name alone.",
      "Site: The Base page links a report on where agent payments settle.",
      "Site: `robots.txt` now says, for every crawler, that search, AI answers and AI training may use the pages we publish. Material from other sources keeps its owners' terms.",
      "Payments: On a server that sets `WALLET_PAY_BUTTON=on`, a tool page can take one payment from a browser wallet and show the answer there: USDC on Base, the exact price, shown before you sign. Card stays the first button, and nobody needs a wallet. It is not on tools that can run longer than the site's connection waits, or that take a password.",
    ],
  },
  {
    date: "2026-12-28",
    title: "Seller ads open to almost every country",
    shownWhen: sellerAdsShown,
    items: [
      "Search: On a server that sets `SELLER_ADS=on`, a business in almost every country can place an ad. Before, only one in the United States could. `/sell/ads` and `/api/seller-ads` name the countries that are not open and say why.",
      "Search: On a server that sets `SELLER_ADS=on`, the order asks for a business tax number only where that country's tax law needs one. A business in the EU or the UK without a VAT number can give its registration number instead. `country` also takes a country's English name.",
      "Search: On a server that sets `SELLER_ADS=on`, the box on an empty ad place now reads \"Advertise to AI agents\" and shows how much this site is used: page views, paid calls and paying wallets from outside, and tool searches once a full week is counted. Paid calls and searches leave out the tests we can recognize as ours. Page views may include some of our own visits.",
      "Search: On a server that sets `SELLER_ADS=on` and `SELLER_ADS_USDC=on`, the checkout for a seller ad can take USDC beside the card when it is opened from the country the business is in. It takes a card only in New York, in the countries the order page names, and where we cannot tell the place.",
    ],
  },
  {
    date: "2026-12-28",
    title: "Smaller fixes",
    items: [
      "Site: `/listed` shows each service's badge as a picture beside its name, where before it linked to it. The pictures are read by our server about once a day and served from this site, so your browser contacts none of those services until you follow a link.",
      "Site: On `/base` and the other chain pages a long seller name ends in an ellipsis, and the label beside it is always readable.",
      "Site: `/changelog` and its feed say \"On this site\" for a feature that is on here, where before they named a server setting.",
      "Site: `/paid-mcp-tools` says at the top which paid calls need a crypto wallet.",
      "Site: The payment lookup on `/refunds` answers in words on the page, and an empty one says what to enter.",
      "Site: `/base` and the other chain pages, `/faq` and `/company` name paying by card beside paying from a wallet while credits are sold, and `/faq` answers \"Do I need crypto?\" with no.",
      "Site: The chain pages count only the tools a wallet can pay for as taking that chain's stablecoin, without the one sold from prepaid credits only.",
      "Site: The chain pages, `/pricing`, `/faq` and `/status` say in ordinary words what they said in ours: \"canary\", \"dispatch\" and \"rail manifest\" are gone from them.",
      "Router: A seller's 200 that says only that the result is pending, with no job id, link or other content, is not taken as delivered: the buyer gets an error and is not charged by us, and no second seller is paid.",
      "Router: When an outside seller's route refuses the empty request that opens a purchase, the router asks once more, unpaid, with the example input the seller publishes for that route. Before, a route that checks its input before asking for payment was passed over. The example is never the buyer's input. The price, wallet and network are checked on that seller's answer to the real request, as before.",
      "Index: A seller whose old address moved answers with the new address's record. A seller last read on a testnet only is remembered and read again, not forgotten at a restart. The guide to selling an API says that addresses ending in workers.dev may not open from mainland China.",
      "Index: The free check of a live origin, `POST /api/index/check`, also reads the OpenAPI document when the manifest only lists addresses. It takes the method, the price and the example input from there and asks one route for its 402 with that example, as a registration does. Before, it said that the documents named no route it could ask.",
      "Index: The answer on `/sell` about the settlement floor is clearer, and says that buyers can pay any listed seller directly.",
      "API: `/openapi.json` is now under 1 MB, so directories and agents with a size limit can read it. It holds every route with its price, networks and inputs, and links the docs. Answer schemas, request and answer examples and every MPP offer are at the new `/openapi-full.json`, and `/openapi.json?tool=<slug>` still gives one tool whole.",
      "API: `/openapi.json`, the tool page and the MCP connector no longer offer a wallet payment for a tool that is paid from prepaid credits only.",
      "AWS: The key set and the OpenAPI document under `/aws` are served while the server is busy.",
      "Payments: A paid call on the MCP connector whose payment is in the message body, sent with a location header that cannot be read, is refused with 451 `location_unreadable` before the payment is checked, as on the tool's own address.",
      "Payments: A 409 for a payment that an earlier call already carried no longer says that the call was not charged: the MCP connector says the outcome is not known there and to check the wallet or balance, and the HTTP answer to a copy sent while the first call runs says that the first call decides.",
      "Payments: On a server with a state database and no receipt signing key, a charge to prepaid credits whose answer was lost before the charge was written is recorded as owed. Before, it was taken and not recorded.",
      "Gateway: On `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, cheaper hosts are preferred for `deepseek/deepseek-v3.2` and `deepseek/deepseek-v4.1-flash-1214`, which some hosts list far above the others. The price, the limits and the models served do not change, and `:nitro` keeps its own order.",
      "Gateway: A model named with `:tee`, which runs on secure hardware, is never answered by another model. If its host is unavailable the call fails with an error that says so, and a prompt too long for the flat price is refused before payment with the metered route to use.",
      "Agents: The APIs here are listed at `/.well-known/api-catalog` (RFC 9727), and the skill file `/SKILL.md` at `/.well-known/agent-skills/index.json` with the digest of its bytes.",
      "Agents: `/.well-known/search` says in an `Accept-Query` header that it takes the QUERY method and with which body types.",
      "Agents: `a2a-card-validate` and `a2a-card-fetch` check an A2A Agent Card against spec 1.0 or 0.3, whichever it is written for. Before, a valid 1.0 card was called invalid. The answer names the version in `specVersion`, or null when the card does not tell.",
      "Agents: On a server that sets `HOME_MARKDOWN=on`, the homepage answers in markdown to a client whose `Accept` header prefers it. It is sent only while the CDN is seen to pass such a request uncached. Browsers get the same page as before.",
      "Agents: On a server that sets `A2A_ENDPOINT=on`, an A2A 1.0 client can search the tools and run one at `/a2a`, free where the tool is free and otherwise paid from a credits key or a wallet, with the price first. The agent card at `/.well-known/agent-card.json` is in the 1.0 shape and names that endpoint; without the switch there is no card.",
      "Agents: On a server that sets `A2A_ENDPOINT=on`, the message that paid for a task answers with the finished task when it is sent again, and is not charged again. Any other message on a finished task says to read it with `GetTask` and not to pay for it again.",
      "Agents: On a server that sets `A2A_ENDPOINT=on`, a message paid from a credits key and sent again with the same `messageId`, tool and input reads its first task and is not charged again for as long as that task can be read (30 minutes), in whatever order the input's fields come, whatever `Idempotency-Key` header comes with it, and with nothing left on the balance. The second of two copies sent at once says to send the message again to read the answer.",
      "Agents: On a server that sets `A2A_ENDPOINT=on`, a task that was paid for is kept for its full 30 minutes however many others its address pays for. When an address has as many paid results as are kept for it, a new call is refused before any payment, with the time to wait.",
      "Agents: On a server that sets `A2A_ENDPOINT=on`, a wallet call to a tool that keeps no answer for a resend, such as the memory tools, says where its answer is read. A wallet call whose tool fails with nothing charged says so, and a paid answer read again no longer names an old balance.",
      "Agents: On a server that sets `A2A_ENDPOINT=on`, a priced call that leaves out a required field gets the input schema and an example, not a price. A refused payment names the amount expected, a failed wallet call says it was not charged, and an unknown tool name is answered with the close ones.",
      "Agents: On a server that sets `A2A_ENDPOINT=on`, a failed call paid from a credits key says whether it was charged. A charged answer the endpoint cannot read is recorded as owed, and a finished task the database refused is written again until it is kept. Until then the charge is on the refund ledger, so a server that stops first still owes it.",
    ],
  },
  // 2.29.17 end
  // 2.29.16 begin
  {
    date: "2026-12-27",
    title: "An empty ad spot says it is for sale",
    shownWhen: sellerAdsShown,
    items: [
      "Search: On a server that sets `SELLER_ADS=on`, the homepage, the seller index, the tool directory and the chain pages show an \"Advertise here\" box where an ad would go, while the page shows no ad and one can be bought. `sponsored=off` leaves the box out too.",
      "Search: On a server that sets `SELLER_ADS=on`, while an ad runs those pages are not kept by shared caches, so a stored copy without the ad is not served in its place.",
    ],
  },
  // 2.29.16 end
  // 2.29.15 begin
  {
    date: "2026-12-26",
    title: "Paying by card made simpler, and a tollbooth ready for real use",
    items: [
      "Payments: The first call from a Tempo wallet that has not paid here before is taken before the tool runs, on routes that can take payment first. If that call fails, send the same payment again to retry it free, or it is owed and refunded after review. From its first paid call on, the wallet pays after the work as before.",
      "Payments: A request with input the tool can only refuse is answered 400 with an example before the 402, so nobody pays to learn of a typo. An empty request still reads the price.",
      "Payments: A 402 for a tool that takes proof-of-work names its free trial address while the caller has a trial left.",
      "Payments: Asking for a credits refund sends one email with the amount and whether it is done, on its way or waiting for a person.",
      "Payments: The low-balance email comes when a balance drops below a quarter of what was last added, never above $2.00 or below $0.50, and shows the exact balance.",
      "Payments: A credits page that asks you to slow down says how long to wait, and a new key has a Copy key button.",
      "Payments: Tool pages say first that a card pays, where a credits key pays for the tool.",
      "MCP: A paid tool call on the hosted connector is not counted toward a request limit. Unpaid requests and refused payments still are.",
      "MCP: The tools your app lists open with when to use them, and a refusal for payment says plainly that nothing was charged and how to pay.",
      "MCP: `payment.info` counts the tools a credits key pays for apart from the few that only a wallet pays for.",
      "Search: `/api/find` and the connector's search find the right tool from everyday wording for more tasks, and pick the page reader for a request to turn a page into text.",
      "API: A tool error other than a 402 carries `error` and `errorCode`, with `hint` and `charged` where they apply. No existing field was renamed or removed.",
      "API: hash and hmac also read `algorithm` and `alg`. Nine tools that take a mode or an order refuse an unknown value with the list of valid ones, where they used a default without saying so.",
      "API: Tools of one family take each other's main field name: csv-lint takes `csv`, the other CSV tools take `text`, and dns takes `domain`.",
      "API: A GET of a free address that takes only POST answers 405 with the method to use. A paid address answers 402 with its price.",
      "Tools: wallet-pnl reads the whole window it accepts. A window longer than the chain's maximum is refused before payment and the answer names that maximum.",
      "Tools: sql-guard blocks more statements that hide a write or read a system table by its plain name, and warns about a `search_path` it cannot vouch for.",
      "Tools: Kalshi market data is read from Kalshi's new read address, with the older one as a fallback.",
      "Tools: The loan and interest tools say how they read a rate above 1: `annualRate` 6.5 is 650%, and 0.065 is 6.5%.",
      "Tools: The DNS tools return no record for a name that leads into a private zone.",
      "Tools: x402-audit fails payment terms a stock x402 client refuses, such as a misspelled scheme, and says why. seller-payability names the same faults.",
      "Tools: The date tools say when a numeric date such as 03/04/2026 has two readings, which one was used and how to be exact.",
      "Gateway: Four model ids that their provider is retiring keep working until their last day, then are served by a named successor, and the answer says so: `google/gemini-3.1-flash-lite-preview` (2026-12-28), `mistralai/codestral-2508` (2026-12-31), `anthropic/claude-opus-4.1` (2027-01-08) and `qwen/qwen3.8-2.4t-a95b` (2027-01-19).",
      "Gateway: Three models left flat-price tiers that their own price is above: `google/gemini-3.5-flash-lite` left nano, `qwen/qwen3.8-max-prime` left base, and `qwen/qwen-2.5-coder-32b-instruct` left auto and grounded. A call that names one on such a tier is told which route serves it.",
      "Router: Listings whose name or category says they sell licensed market data (stock, equity, ETF and option prices, and live currency quotes) stay in the marketplace for a direct purchase. Route-and-execute does not buy those unless we have cleared the source.",
      "Router: A directory of professionals who advertise under their own names, such as attorneys or plumbers, with their office phones is delivered in more layouts.",
      "Index: Each seller has a status page at `/marketplace/seller/<host>` that says in plain words how the listing reads, why, and what to do next. `/sell/status-words` explains every status word.",
      "Index: A failed registration names the address we read, the status and the content type we received, and leaves no public row.",
      "Index: Sellers can paste a manifest, an OpenAPI document or a 402 answer into the free check on `/sell` before they register. It also names what would stop a buyer from paying, such as a price in dollars where the token's smallest unit belongs, an unknown network or a missing wallet address. A pasted document is only read, never fetched or listed. Leave the box empty, or call `POST /api/index/check`, and the check reads your live site instead, without paying or listing it.",
      "Index: A listing we have not been able to re-read is marked stale, then removed if it stays unread.",
      "Index: A route is shown as callable now only after it has answered us with a 402.",
      "Site: The tool directory has filters for network and price, a sort by price, page links, and a label that says who you pay.",
      "Site: The home page shows how one paid call works, step by step.",
      "Site: The section tabs wrap onto new lines on screens wider than a phone, so no tab is out of view there. On a phone they scroll sideways.",
      "Site: `/listed` shows where this service is listed elsewhere.",
      "Site: The refunds page opens with the rules for prepaid credits, in the words of the terms.",
      "Site: The terms say that listed sellers are independent of us, and that a refund after a fraud warning follows our review except in the few cases the terms name.",
      "Operations: A self-hosted server shows its own operator's name and contacts, and its own site name and a plain mark where `OPERATOR_SITE_NAME` is set. Our changelog, blog and transparency pages link to this site instead.",
      "Operations: A self-hosted server names its operator in its emails, checkout, agent card and manifest, lists only the networks it accepts, and stops at start with a clear message for a bad port or address. A private key pasted where a wallet address belongs is refused and never printed. `scripts/check-own-copy.js` looks through your running copy for text that still describes this site.",
      "Operations: `OPERATOR_REFUND_URL` names a self-hosted server's own refund page.",
      "Index: Registration reads an address typed without `https://` as https.",
      "Operations: The settings tables are generated from the code, and the server names at start any tool it cannot run and why.",
      "Reliability: A decision service that is still loading answers 503 with how long to wait.",
      "Reliability: Limits, spent proof-of-work puzzles and removed answers are shared across every server more strictly.",
      "Packages: agent402-mcp 0.24.0 adds `npx agent402-mcp login`, which signs you in by email and stores a new credits key for the balance you bought by card. The key you had for that balance stops working. With an empty wallet the free tools keep working. `pay.fetch` pays a Tempo price in more of Tempo's dollar tokens.",
      "Packages: agent402-client 0.15.3 gives every error a code, a status, a reason and the answer's body, and `callWithReceipt()` returns the signed receipt of a call with a way to check it.",
      "Packages: The framework adapters take a prepaid credits key and throw the client's error classes. The JavaScript and Python adapters can return the signed receipt.",
      "Packages: agent402-tollbooth 0.15.0 leaves search engines, link previews, monitors and common free paths alone, runs on a plain Node server, takes settings per kind of agent, and gains `--help` for every setting, a dashboard sign-in and a stats file. Its Worker template keeps its counts, and a setup problem lets visitors through rather than failing them. A payment service that hangs no longer holds up the site, a payment whose outcome is not known is never called uncharged, and assistants fetching a page for a person are free by default (`TOLLBOOTH_PRESET=all` charges them; an owner who has not chosen is told at start). The WordPress plugin now checks proof-of-work itself.",
      "Operations: Every sample, install line and generated setup file names the operator's own address, a server says which settings credits and sign-in still need, and `OPERATOR_TOOLS_DIR` adds an operator's own tools from a local folder. `npx agent402-mcp init` keeps `AGENT402_URL`.",
      "Packages: With a credits key, agent402-mcp runs the pure-CPU tools free through proof-of-work and uses no credits; `AGENT402_PREFER_POW=off` debits them as before.",
      "Packages: The client and every adapter read `AGENT402_CREDITS_KEY`, `AGENT402_MAX_PER_CALL` and `AGENT402_MAX_USD_PER_DAY`, take a key pasted with quotes or `Bearer`, and can check a key's balance. Failed calls in the Python adapters raise Agent402 error classes.",
      "Packages: The agent402-tollbooth proxy passes a site through unchanged: every cookie, uploads of any size, compression, ranges and WebSockets, with the visitor's address and https stated to the site behind it. The dashboard lists each settled payment and counts only those as paid; the record holds the newest 500 for at most 90 days, and `TOLLBOOTH_PAYMENT_LOG=0` turns it off.",
      "Packages: agent402-model-provider 0.9.7 installs what a wallet needs by itself, checks a credits key before it stores it, and lists chat models only.",
      "Packages: `payment.info` in agent402-mcp states the credits balance and says when the service does not know the key.",
      "Packages: The Claude Code plugin includes the server that can pay, beside the free connector.",
      "Packages: Every package reads the service address from `AGENT402_URL`, then `AGENT402_BASE_URL`, then `AGENT402_UPSTREAM`, and warns when two of them differ. The actions plugin and the model provider read their own name first before.",
      "Packages: A key from the environment or stored on the computer is used only at the default address or one the environment names. For another address passed in code, with `--upstream` or in the plugin config, pass the key there too, or set `AGENT402_URL`; a warning says so.",
      "Packages: In the tool-list adapters, a paid tool you name in `slugs` stays in the list when a credits key or a wallet is set. A tool that takes a wallet only is named in a warning.",
      "Packages: `agent402-model-provider doctor` exits with an error for a key that does not work, and names an address that does not answer.",
    ],
  },
  {
    date: "2026-12-26",
    title: "Tempo: two tokens by default",
    shownWhen: tempoOusdShown,
    items: [
      "Payments: On a server that offers Tempo, an unset `TEMPO_CURRENCY` now means `TEMPO_CURRENCY=usdc,ousd`, so its 402s offer USDC.e and OUSD. Set `TEMPO_CURRENCY=pathusd` to offer pathUSD alone, as before.",
    ],
  },
  {
    date: "2026-12-26",
    title: "Prepaid credits by card come first",
    shownWhen: creditsSalesEnabled,
    items: [
      "Credits: The guides, tool pages, package READMEs and payment messages show paying by card with a prepaid credits key before paying from a wallet.",
      "Credits: A credits key pays a tool called with either GET or POST. A failed call says `charged: false`, and `X-Credits-Balance` states the balance after that call.",
      "Credits: `/api/pricing` marks each tool a credits key pays with `creditsPay`.",
      "Credits: A returning buyer adds to the balance they already have unless they ask for a new key.",
      "Credits: The sign-in, email and purchase pages use plainer words and say who can buy and how.",
      "Credits: After a card fraud warning the key is paused and the unspent balance is listed for a person to approve, unless the card network has already stopped the case itself.",
    ],
  },
  {
    date: "2026-12-26",
    title: "BNB Chain on every route that takes more than one chain",
    shownWhen: bnbRailEnabled,
    items: [
      "Payments: On a server that sets `BNB_RAIL=on`, the 402 of every route that takes more than one chain offers BNB Chain. A 402 holds at most 16 payment options; one over that leaves out the Base payment channel first, then the batched option on Arc. Base's and Arc's exact options stay.",
    ],
  },
  {
    date: "2026-12-26",
    title: "Contractor report covers organizations only",
    shownWhen: contractorReportEnabled,
    items: [
      "Reports: On a server that sets `CONTRACTOR_REPORT=on`, the contractor report covers organizations only. A search that reads as a person is refused before any charge, and figures cover one registered entity and those its profile links to it.",
    ],
  },
  {
    date: "2026-12-26",
    title: "How many search and buy here, for sellers who advertise",
    shownWhen: sellerAdsShown,
    items: [
      "Search: On a server that sets `SELLER_ADS=on`, `/sell/ads` and `GET /api/seller-ads` say how many tool searches, paid calls from outside buyers and different paying wallets the site had over the last 30 full days. The searches are shown from 7 full days of counting. Each figure names its days, what it leaves out and when it was read. One we cannot read is left out.",
      "Search: On a server that sets `SELLER_ADS=on`, a new guide at `/guides/advertise-your-x402-api` says who can buy an ad, how to pass each check, how to write words that match searches, and how an agent orders one.",
    ],
  },
  {
    date: "2026-12-26",
    title: "A free first week for invited sellers",
    shownWhen: sellerAdsFreeWeeks,
    items: [
      "Search: On a server that sets `SELLER_ADS=on` and `SELLER_ADS_FREE_WEEKS=on`, a seller with an invitation code from us can run one ad free for 7 days. The same checks apply, and the ad says that we gave the place free.",
    ],
  },
  {
    date: "2026-12-26",
    title: "Seller ads say more of what they got",
    shownWhen: sellerAdsShown,
    items: [
      "Search: On a server that sets `SELLER_ADS=on`, an ad's private page gives its open rate, where it was shown and opened (search page, homepage, marketplace pages, API, MCP connector), and whether browsers, known robots or other programs opened it.",
      "Search: On a server that sets `SELLER_ADS=on`, a seller gets one report by email when its ad has run its full time. It has the ad's counts and, where our public readings cover the address, the payments that address received from anyone in those days and in the 7 days before.",
      "Search: On a server that sets `SELLER_ADS=on`, the homepage, the seller index, the tool directory and the chain pages can each show one labeled seller ad, in its own box apart from the listings. It changes no listing, order or ranking, and `sponsored=off` leaves it out. The page about ads lists every ad running now.",
      "Search: On a server that sets `SELLER_ADS=on`, an ad's text can speak to its reader (\"your invoice\"). Before paying, a seller sees which of its words may be a problem, why, and plainer words where there are some.",
      "Search: On a server that sets `SELLER_ADS=on`, an order for a seller ad shows the ad as it will look before it is paid for, and its words can be changed on its private page until then. A newer order, or going back from the card page, frees the place at once.",
      "Search: On a server that sets `SELLER_ADS=on`, a seller can give a page for people with its ad. A browser that opens the ad goes there, and a program goes to the paid address.",
      "Search: On a server that sets `SELLER_ADS=on`, a chain's page shows an ad only when the ad's address takes payment on that chain.",
      "Search: On a server that sets `SELLER_ADS=on`, the link of an ad that has ended opens a page that says so, and the ad's private page offers another order. The private page names its times in UTC, and the email about a declined ad links it.",
      "Search: On a server that sets `SELLER_ADS=on`, an ad's words never stop its order. Words that name a rival, promise a return or offer cash for bitcoin are pointed out to the seller and to the person who reads every ad and decides. New words for a running ad are shown once a person has read them.",
      "Search: On a server that sets `SELLER_ADS=on`, an ad is screened again when it is paid for and before it starts, and an order changed during its checks has to pass them again. One address adds at most a few opens an hour.",
      "Search: On a server that sets `SELLER_ADS=on`, when our word check knows words of a kind of service our terms refuse, or of a comparison with others, the seller is told which before it pays. A person reads every ad and may decline it. A declined seller is told the reason, the words at fault and the day the refund is sent by.",
    ],
  },
  // 2.29.15 end
  {
    date: "2026-12-25",
    title: "Clearer prices and addresses for sellers that moved",
    items: [
      "Index: A site that has moved and now lists nothing at its old address folds into its new address, where the old address could stay listed beside the new one.",
      "Index: A search for a seller by name, site or payment address that matches its old site names the site it moved to (`currentHome`).",
      "Index: Every seller the index has checked gets a reputation record; a seller just added gets one at the next pass. When a re-check you asked for was not made, the record says so (`not_read`) and you can ask again.",
      "API: The price range that seller-trust and seller-dossier give (`priceRangeUsd`) covers the lowest and highest price a seller's OpenAPI declares, and says so when that differs from its latest quotes.",
      "API: `/acp/manifest` and `/openapi.json` give the proof-of-work challenge address with the tool's `slug` in it.",
      "Router: Route-and-execute withholds fewer good answers that hold job adverts or product codes when it checks for personal data.",
      "Reliability: After a restart of the store our servers share, they reconnect to it on their own.",
      "MCP: The setup pages say what to do if your app refuses a dot in a tool name: use `https://agent402.tools/mcp?tool_names=underscore`, which lists the same tools with underscores.",
      "Site: The terms say how to have a service removed from the index: an email from an address at the listed domain, or a note on the site if no address there can write to us. A `robots.txt` rule limits later reads and does not remove a listing.",
      "Packages: agent402-mcp 0.23.10 names the underscore address in its README.",
      "Packages: agent402-tollbooth 0.14.7 closes the connection when your site's answer ends early after part of it was sent, so a client never takes a partial answer for a whole one. Its README has a dry run that asks your own test client to pay.",
    ],
  },
  {
    date: "2026-12-25",
    title: "Region block: default countries",
    shownWhen: sanctionsGeoBlockEnabled,
    items: [
      "Payments: Requests from Syria are no longer refused by default (`SANCTIONS_GEO_BLOCK`, on by default). A server that adds a country with `SANCTIONS_GEO_COUNTRIES` still refuses it, and its terms name that country.",
    ],
  },
  {
    date: "2026-12-25",
    title: "Refunds of credits paid in USDC",
    shownWhen: creditsCryptoOn,
    items: [
      "Credits: On a server that sets `CREDITS_CRYPTO=on`, a purchase or top-up paid in USDC is refunded in USDC to the wallet that paid, once a person here approves the refund. Card refunds work as before.",
      "Credits: On a server that sets `CREDITS_CRYPTO=on`, USDC is left out of a checkout opened from New York and of a top-up for a balance billed there. The card stays available.",
    ],
  },
  {
    date: "2026-12-25",
    title: "Credits topped up from a wallet",
    shownWhen: creditsApiPurchaseOn,
    items: [
      "Credits: On a server that sets `CREDITS_MPP_PURCHASE=on`, software that holds a business credits key can top it up with a fixed pack paid in stablecoins on Tempo, at `POST /api/credits/purchases`. A top-up paid from a wallet is final and is not refunded on request.",
    ],
  },
  {
    date: "2026-12-25",
    title: "Seller ads are read before they start",
    shownWhen: sellerAdsShown,
    items: [
      "Search: On a server that sets `SELLER_ADS=on`, we read each paid ad before it starts, normally within one business day, and its 7 days count from the moment it starts.",
      "Search: On a server that sets `SELLER_ADS=on`, an ad we decline or do not read within 3 days is refunded in full. We send that refund within 2 business days; the advertising terms name the exceptions.",
    ],
  },
  {
    date: "2026-12-25",
    title: "Seller ads paid in USDC",
    shownWhen: sellerAdsUsdc,
    items: [
      "Search: On a server that sets `SELLER_ADS=on` and `SELLER_ADS_USDC=on`, the checkout for a seller ad can also take USDC when a business based in the United States opens it from a US state other than New York. A refund goes back in USDC to the wallet that paid, once we approve it.",
    ],
  },
  {
    date: "2026-12-22",
    title: "Moved sellers fold into one listing, and price ranges shown",
    items: [
      "Index: A seller that moves to a new address with a permanent redirect is listed once, at the new address: its routes fold together by address even when the tool names changed, and, once the new address lists all of its routes, the old one leaves search, routing and the tool directory. A recorded move is kept while the old site is only unreachable, and ends when its marker is taken down.",
      "Index: A route quoted per request whose OpenAPI declares a dollar range (`x-payment-info` with a minimum and a maximum) carries it as `declaredPriceRangeUsd`, and the tool directory says it is quoted per request, with the highest price. A route listed at one price carries the range too when its seller declares one, and the directory shows the highest price.",
      "Index: A re-check a seller asks for no longer waits longer because its documents had not changed.",
      "API: `/api/x402/seller-trust` counts distinct payers in `routerGate` and says whether they meet the router's minimum (`meetsPayerThreshold`).",
      "API: `/api/pow/challenge` without a `slug` answers 400 with what to add, and `/api/pow`, the manifest and `/api/pricing` carry a template and an example of the challenge address.",
      "API: `sql-guard` warns on a `pg_` table or function in your own schema that it does not know, since PostgreSQL extensions use that prefix. If it is your own object, send `allow: [\"unknown-pg-name\"]` and the statement can pass.",
      "Search: While the seller index is catching up, for example after a restart, `/api/find` and `/api/route` answer from the sellers read so far and say so (`indexing: true`), where some searches were answered busy.",
      "Payments: When a wallet's runs keep ending because the x402 payment behind them expired first, its next payment can be settled before the run, so a slow run can finish. The same applies when a wallet that has not paid here before starts several runs at once on payments that expire within four minutes, as Solana payments do. If the run then fails, the payment is owed back, as for any payment settled first. An `upto` or Circle batched payment cannot settle first, so a short-lived one from that wallet is answered with the ask for an exact payment, with nothing charged.",
      "Packages: agent402-mcp 0.23.9 ships the site's current listing-text rules.",
    ],
  },
  {
    date: "2026-12-22",
    title: "Ads for sellers",
    shownWhen: sellerAdsShown,
    items: [
      "Search: On a server that sets `SELLER_ADS=on`, a seller based in the United States can place one labeled ad for its own paid service in tool search: $10 for 7 days, by card, at `/sell/ads`. The ad sits apart from the results and changes no result, ranking or router choice. Add `sponsored=off` to a search for an answer without ads. The terms are at `/advertising-terms`.",
    ],
  },
  {
    date: "2026-12-21",
    title: "Seller prices and routes read once and right",
    items: [
      "Index: A whole-number price of 1,000 or more is read as USDC base units in two more shapes: a price object that names USDC as its `asset` with a `network`, and a plain `price` under a manifest whose top-level payment options name USDC by address. For example, `\"amount\": 5000` is $0.005, not $5,000.",
      "Index: A route that a seller's manifest and OpenAPI name with different placeholders (`/v2/accounts/{id}` and `/v2/accounts/{account-id}`) is listed once, under the OpenAPI's name, when both give it the same method and no different price.",
      "Index: A listed seller we hold no paywall reading for is normally checked within a day, not only when the slower rotation reaches it. The seller pages say a site is read less often while its documents stay unchanged, and its paid routes separately.",
      "API: `/api/pricing` marks a route whose only x402 scheme is `upto` with `x402Schemes: [\"upto\"]` (`policy-finder` and `room-types-batch`), so an agent learns it before paying.",
    ],
  },
  {
    date: "2026-12-21",
    title: "Search for several checks at once, and easier version changes",
    items: [
      "Search: A search that asks for several website checks, one of which no tool here does yet (an accessibility or WCAG check), is answered for the rest: the matching tools are no longer marked weak, and the answer names the missing part in `notOffered` with how to ask for it. An accessibility check asked for alone is a capability gap on search, routing and route-and-execute alike: no match unless a listing is named for it, with a `notOffered` note on search.",
      "Search: \"contrast\" is no longer read as a typo for \"contract\", so a color-contrast search no longer lists smart-contract tools.",
      "Search: A short search about a website or SEO that names no chain, payment or API word lists the blockchain, wallet, payment and API-spec tools after every other match.",
      "Search: \"website audit\" beside an SEO, launch or speed word ranks the SEO, launch or page-speed tools first instead of the domain security audit.",
      "Search: `catalog.search` and `catalog.find` descriptions end on a whole sentence or a whole word, never mid-word or on an abbreviation; launch-check lists its checks, and a skill pack its steps, in `covers`. `/api/find` keeps the full description.",
      "Install: The install hints and the install guides say what to do after changing the pinned version: run `npx -y agent402-mcp@<version> --version` once before restarting the app, or install it globally, so the first start is not a download that can outlast the app's start-up limit.",
      "Payments: An x402 payment whose signed `validBefore` or Permit2 deadline is written with leading zeros is held to the same payment-life check and run window as the plain number.",
      "Site: The five-alert limit on free email alerts counts one inbox however its address is spelled (a `+tag`, Gmail's dots), as the other per-address limits do.",
    ],
  },
  {
    date: "2026-12-21",
    title: "Masking in form inboxes",
    shownWhen: formInboxOffered,
    items: [
      "Tools: Form inboxes (on a server that sets `FORM_INBOX=on`) mask more split spellings before a post is stored: a card number over whole lines of one message under a card label (such as \"Card number:\"), spaces, dots, commas and dashes between its groups included, and a recovery phrase split or padded two ways at once (halves with filler words, a labeled second half in another field, thirds with a word between), as each already was when written one of those ways alone.",
    ],
  },
  {
    date: "2026-12-21",
    title: "Fewer pauses after a crawl",
    items: [
      "Reliability: After a crawl changes many seller listings, the seller list that search, routing and the chain pages read is rebuilt in short steps while the previous list serves, so the server no longer pauses for a second or more to rebuild it inside one request.",
    ],
  },
  {
    date: "2026-12-20",
    title: "Seller listings, refusals and the demand board",
    items: [
      "Index: A route that a seller's documents spell in two ways at one price, or that an outside registry also lists, is one row, unless the registry records several offers on it.",
      "Index: When a registry and the seller disagree on a price, the listing shows the seller's price (the one its live 402 asked, where that was read) and marks the conflict.",
      "Index: A route priced in the seller's manifest is no longer listed as free because its OpenAPI document gives no price.",
      "Index: When the x402 self-serve listing is full, a newly registered origin waits in line, and is read automatically when a slot frees up and listed if it verifies; registering again reports its place in line.",
      "Payments: A refused payment carries the facilitator's own reason where it gives one, and a refused Permit2 payment says what to fix: the approval, balance, nonce, deadline, spender or amount.",
      "Payments: A new refusal reason, `transfer-reverted`: the transfer failed when it was simulated.",
      "Tools: `demand-radar` rows carry `notDemand` for placeholder text and one-word searches, which stay listed and never qualify; a search is not recorded as unmet when outside sellers could not be checked.",
    ],
  },
  {
    date: "2026-12-20",
    title: "Scheduled checks",
    items: [
      "Listings: Our entries on x402scan and MPPScan are refreshed after a deploy when the catalog changed.",
      "Checks: Outside copies and package releases that only lag wait 7 days before a check opens an issue; a lower price shown elsewhere, a published security advisory on a payment package we pin, and a check that cannot be read do not wait the 7 days.",
      "Checks: The model cost check compares prices at every hour of the day, and a short gas price rise no longer marks a fee wallet low.",
      "Operators: On agent402.tools, we get one early mail when a wallet of ours is running low.",
      "Operators: `unpaidBatches` on `/api/gateway-status` reads `burst` while the unpaid batches of the last 24 hours are at their budget. No request is refused for it.",
    ],
  },
  {
    date: "2026-12-20",
    title: "Credits and start pages",
    items: [
      "Site: On a server that sets `CREDITS_SALES=on` and `MCP_OAUTH=on`, /credits puts the steps for Claude and the packs first, with the terms of a purchase directly under them; the page after paying shows how to connect Claude above the key, and \"Copied\" only once the browser has copied it.",
      "Site: /start asks which app you use and opens its steps.",
      "Site: On a server that sets `CREDITS_SALES=on` and `MCP_OAUTH=on`, the purchase email says that Claude needs no key.",
    ],
  },
  {
    date: "2026-12-20",
    title: "SQL check",
    items: [
      "Tools: `sql-guard` no longer passes a write whose range runs from midnight to the last minute of a day, since a column that keeps only a time reads that as every row: it answers a warning that says how to write the range.",
    ],
  },
  {
    date: "2026-12-20",
    title: "Batch payments",
    shownWhen: batchJobsEnabled,
    items: [
      "Payments: On a server that sets `BATCH_JOBS=on` and does not set `GATEWAY_SETTLE_FIRST=off`, a batch whose payment allows it is charged after its first inputs, once the rest clearly fits in its time or just before the payment expires, when its wallet holds two calls that did not settle, or its buyer had an unpaid batch cut short by the server's own limits in the last 30 minutes, or its wallet has not paid the server before while unpaid batches have reached the server's budget for them. If that batch then fails, the same request sent again with the same payment runs it free, or the charge is owed back.",
      "Reliability: On a server that sets `BATCH_JOBS=on`, batches of several inputs to a tool whose queries are sent at a set pace take turns, and one found not to fit in its time is refused early.",
    ],
  },
  {
    date: "2026-12-19",
    title: "Batch calls",
    shownWhen: batchJobsEnabled,
    items: [
      "Tools: On a server that sets `BATCH_JOBS=on`, the sample request `/api/pricing` gives for the batch tool (`fromInput`) names a tool that runs in a batch.",
      "Reliability: On a server that sets `BATCH_JOBS=on`, a batch of several inputs is refused before any input runs, uncharged, when its payment has too little time left to run and settle them.",
      "Reliability: On a server that sets `BATCH_JOBS=on`, a batch that runs out of time says so and asks for fewer inputs.",
      "Reliability: On a server that sets `BATCH_JOBS=on`, a batch starts no further input once its answers pass the size one batch answer holds.",
    ],
  },
  {
    date: "2026-12-19",
    title: "Claude connector page: by-use prices",
    shownWhen: () => mediaMeterEnabled() && meterEnabled(),
    items: [
      "MCP: The Claude connector's page shows the same price as the connector for a tool charged by use.",
    ],
  },
  {
    date: "2026-12-19",
    title: "Page reads, PDF headings and connector search",
    items: [
      "Tools: Page reads leave out a heading whose wrapper the page hides (hidden, aria-hidden, or an inline display:none or visibility:hidden), as they did before v2.29.6.",
      "Tools: PDF to markdown keeps numbered steps such as \"1. Enter your name\" as text, keeps titles such as \"2024 Annual Report\" as headings, and its word count covers the markdown returned.",
      "Tools: Recent earthquakes reads a month of quakes below magnitude 2.5, which the size limit refused, and its answer carries the shared partial-list fields.",
      "Tools: The weather anomaly, forecast stability and seasonal outlook answers name their precipitation unit.",
      "MCP: The Claude connector's tools.search matches the end of a longer word in a tool's name (quakes) and plain words for a forecast (rain, snow).",
      "Reliability: A browser job that runs out of time after its worker woke names a retry time.",
      "Router: Route-and-execute recognizes more ways a phone number is written when it checks a seller's answer for lists of people's contact details.",
      "Router: Route-and-execute also recognizes lists of people's names, jobs and contact details set apart only by spaces.",
      "Router: When no other seller is eligible, route-and-execute tells a buyer that a matching seller is paused for them because an answer from it was withheld for appearing to hold personal data.",
      "Router: A decide/execute run no longer charges for a step whose answer was withheld.",
      "Router: Route-and-execute passes over an outside seller for up to 24 hours once the payments counted against it for calls that delivered nothing reach a limit, which rises as it delivers.",
      "Router: Route-and-execute checks a call for the body fields an outside seller's published request contract requires before it pays that seller.",
      "Privacy: The terms and the privacy policy describe answers withheld for appearing to hold personal data: when the buyer is not charged or is repaid, the pause of up to 30 days on that seller, and the record kept for it.",
    ],
  },
  {
    date: "2026-12-18",
    title: "Claude connector: by-use prices",
    shownWhen: () => mediaMeterEnabled() && meterEnabled(),
    items: [
      "MCP: The Claude connector lists audio.transcribe as \"up to\" its price, since credits are charged by the recording's length.",
    ],
  },
  {
    date: "2026-12-18",
    title: "Claude connector listings and tool answers",
    items: [
      "MCP: The Claude connector lists each tool's price ahead of its source credits, so no listing loses it.",
      "MCP: The Claude connector's tools.search no longer matches a tool on filler words: a request no tool serves now gets no matches and the list of tools.",
      "MCP: browser.render says that a page read without the browser (rendered: false) costs the same.",
      "Tools: Air quality reads in the place's local time and names its timezone; current, hourly, daily and historical weather, and the weather risk brief, name their precipitation unit.",
      "Tools: US weather alerts add the event's end time beside the alert message's expiry.",
      "Tools: Recent earthquakes take a numeric minimum magnitude and a limit up to 100, and say when more quakes exist than were returned.",
      "Tools: SEC full-text search can order its best hits newest first, and 8-K hits list their item numbers.",
      "Tools: Treasury yield history can return one maturity, such as 10Y.",
      "Tools: PDF to markdown no longer turns page markers, or a number followed by a lower-case word (\"1040 on line 1\"), into headings.",
      "Tools: Page reads keep section headings and drop edit links, reference lists and navigation boxes, so word counts reflect the article.",
      "Tools: Upcoming holidays name December 26 in Canada Boxing Day.",
      "Reliability: A paid browser call that reaches a worker still starting up waits for it instead of failing on the first refused connection.",
    ],
  },
  {
    date: "2026-12-18",
    title: "Guides for buyer questions",
    items: [
      "Site: Four new guides answer common buyer questions: SEC filings, crypto prices and web scraping per call for an AI agent, and adding paid tools to an MCP client. Each has a copy-paste example and an FAQ.",
      "Site: `/credits` says plainly that it is pay-per-call for AI agents by credit card, with no crypto needed.",
      "Site: Pages state the catalog size as \"500+\".",
      "MCP: The Claude connector's page has a troubleshooting section, opening its address in a browser goes to that page, and tools that spend credits are marked as spending, so Claude asks before running them.",
      "Payments: The MPP Lightning offer names the invoice's payee as its recipient.",
    ],
  },
  {
    date: "2026-12-18",
    title: "Model provider on ClawHub",
    items: [
      "Packages: agent402-model-provider 0.9.6: its README names the ClawHub install by the publisher-scoped package name, with the `clawhub:` prefix. `npm:agent402-model-provider` installs from npm on every host, as before.",
    ],
  },
  {
    date: "2026-12-18",
    title: "Private request headers",
    items: [
      "API: a request carrying one of Agent402's own private request headers answers again instead of a 500: the header is taken off the request without breaking a later read of its headers.",
      "Index: a removed seller stays out of the MPP index too, and an origin written with a trailing dot counts as the same seller.",
    ],
  },
  {
    date: "2026-12-18",
    title: "Research tool prices",
    items: [
      "Tools: `demand-radar` and `bestsellers` cost $0.05 a call, up from $0.005.",
    ],
  },
  {
    date: "2026-12-17",
    title: "Dotted names and model tags",
    items: [
      "Listings: A wallet name written with \"_dot_\" or a character drawn as a dot (a middle dot, a one-dot leader, a bullet) is shown as [address], as \"seller DOT eth\" already was; pairs and lists of tickers or networks (USDC·ETH, Base•Solana) stay as written.",
      "Packages: agent402-mcp 0.23.8 shows a wallet name written with \"_dot_\" or a character drawn as a dot as [address].",
      "Gateway: A \":online\" or \":batch\" model tag written with hidden characters, full-width letters, percent escapes, or after a comma or space is refused with the same 400 as \":online\" or \":batch\", never charged.",
    ],
  },
  {
    date: "2026-12-17",
    title: "Seller addresses",
    items: [
      "Listings: A payment address written in a seller's own words, with or without its prefix, is shown as [address]; a hash named as one (commit, SHA, transaction) stays as written.",
      "Packages: agent402-mcp 0.23.7 shows a payment address written in a seller's own words as [address].",
      "Gateway: A model variant the upstream lists as its own model (\":tee\") is served only once it has its own price; until then the chat routes refuse it with a 400, never charged.",
    ],
  },
  {
    date: "2026-12-17",
    title: "Focused pages and steadier payments",
    items: [
      "Site: AI chat, images and video, and blockchain data each have one page with live prices, a first call to copy and their own OpenAPI document.",
      "Site: The home page description leads with AI chat, images, video and blockchain data.",
      "Site: Text on the how-to-pay, speech and integrations pages uses the full page width, code on a phone starts below its Copy button, and the Docs menu lists one x402 and MPP explainer.",
      "Site: /privacy states what the operator record keeps and that a count of unpaid price quotes marks uptime and trust checkers.",
      "Payments: A retry of a payment already taken is not refused or cut short because its authorization has aged.",
      "Payments: A Solana call settled before its run is no longer ended by the blockhash window.",
      "Payments: Extract, meta, render, screenshot, pdf and memory check a short-lived payment before the run.",
      "Payments: Copies of a wallet's old payments no longer count against that wallet, and a payment that is live, unused and covered by the wallet's balance goes on whatever was refused before it.",
      "Payments: A Tempo account whose runs keep outliving their payments pays before the run, so slow calls finish; if that run fails, the same payment sent again runs it free, or the amount is recorded as a refund owed.",
      "Payments: A wallet topped up right after paying is no longer refused on an old balance.",
      "Payments: A payment already taken gets its kept answer, and a wallet that just settled does not queue behind its own calls.",
      "Payments: A Solana run ends inside what its blockhash has left, read from the chain.",
      "Gateway: A stream ended by the server's size or time limit is billed on what it produced, pictures and hidden reasoning included, never above the quote.",
      "Gateway: Judgment routes answer with Jev 1.16.0; name `jev-1.14.0` to keep the earlier version.",
      "Gateway: New: `POST /v1/videos/clip-lite` makes a silent 4-second 480p clip from text for $0.12. Model-backed, one model, no failover.",
      "Gateway: A prompt that spells a tokenizer control token, such as `<|endoftext|>`, is quoted and answered as ordinary text.",
    ],
  },
  {
    date: "2026-12-17",
    title: "Tools, jobs and forms",
    items: [
      "Listings: Seller text that asks for a top place or gives the reader a role is left out of the index.",
      "Listings: Listings for video, image, chat, scraping, transcription, wallet balance and stablecoin peg tools open with what the tool does.",
      "Listings: Tool search matches what you mean as well as the words you use, and gives the same ranking on every search surface. When no tool does a task, search says so and marks any tool it still lists as a weak match.",
      "Listings: A free method is no longer listed at another method's price.",
      "Listings: Payment addresses inside sellers' own words are shown as [address]; a listing's payment fields are unchanged.",
      "Listings: The Solana board keeps up with very busy sellers.",
      "API: Memory recall over a full namespace uses less server time; results are unchanged.",
      "API: `linkedin-article` results with large images are kept when run as a job.",
      "API: Closing a result download early no longer slows other callers on the same network.",
      "API: More tools check the form of their input before payment.",
      "API: Memory note metadata is limited to 8 KB.",
      "Tools: Out-of-range dates and amounts, and unreadable text, answer 400 with the reason.",
      "Tools: `images-to-pdf` and PDF text extraction use less memory on large or malformed images, and several PDF merges sent at once no longer block each other.",
      "Tools: `sql-guard` warns on a range that ends in a rounded clock (`LOCALTIME(0)`) or starts at empty text, and on functions of extensions that send, queue or delete (`net`, `pgmq`, `drop_chunks`). It blocks monitoring extensions' views in any schema, SQL sent to other nodes, and settings that name server directories. A long interval text no longer delays an answer.",
      "Tools: `onchain-sql` refuses, before sending and uncharged, a file, URL or remote table function it recognizes anywhere in a query, and tables it does not hold in more positions.",
      "Tools: `perp-signal` costs $0.006, less than its five reads apart, and its 402 shows a sample answer. The raw perpetuals tools name it as the next call in `next`, on answers and 402s.",
      "Tools: `trip-planner` forecasts every stop and measures every leg, up to 6 stops. `loan-comparison` works out both offers and discounts at 5% a year.",
      "Tools: `wallet-balance` names Polygon's native coin POL.",
      "Tools: `policy-finder` no longer reads the time a refund takes to handle as the time a buyer has to ask for one, and a no-refund rule with an exception carries it in `exceptions`, beside the value.",
      "Tools: More answers that carry outside text are marked `untrustedContent: true`.",
      "Tools: A run ends inside its payment's window, so a slow upstream is a 504, not a failed payment.",
      "Credits: Ready examples after buying credits and on a new balance's page: pick a task, change the input, and run it from the balance at the price on the button.",
      "Credits: The starter balance counts more spellings of one inbox as one.",
      "Packages: agent402-mcp 0.23.6 leaves out more seller text that asks for a top place, gives the reader a role or asks for a payment, and moves to mppx 0.23.5.",
      "Packages: agent402-tollbooth 0.14.6 treats a `trust proxy` function that trusts by position like a hop count.",
    ],
  },
  {
    date: "2026-12-17",
    title: "Masking in form inboxes",
    shownWhen: formInboxOffered,
    items: [
      "Tools: Form inboxes mask a card, SSN, key or recovery phrase split across fields or broken inside one, with words beside the parts, and webhook deliveries are shared between owners.",
    ],
  },
  {
    date: "2026-12-17",
    title: "Fewer pauses, one page width",
    items: [
      "Operations: Memory held outside the JavaScript heap (fetched bodies, typed arrays) counts toward the heap's growth limit instead of starting a full collection each 64 MB, so background reads cause fewer pauses. `GC_EXTERNAL_LIMIT=off` keeps the engine's default.",
      "Site: The memory, contribute, quickstart, accessibility, how-to-pay, speech, learn, workflows, transparency and integration pages use the same column width as the rest of the site.",
    ],
  },
  {
    date: "2026-12-17",
    title: "Bounded answers in the model provider",
    items: [
      "Packages: agent402-model-provider 0.9.5 bounds two reads of the local proxy on the Responses wire with custom tools: a JSON answer past 96 MB is refused as it arrives, and a stream whose one event passes 16 million characters is stopped. Every stream now waits for a slow client instead of holding the answer in memory.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Text fills its line",
    items: [
      "Site: Paragraphs, lists and table text fill the full page width: a word moves to the next line only when it does not fit. The 2026-12-15 change to line wraps had left many lines ending early.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Final review fixes",
    items: [
      "API: A compressed request body to `/v1/metered` is refused with 415, as on the other routes that take a large body.",
      "API: Refused payments signed by the wallet they name are also counted per client address. Past that count, a signed payment from the address goes on when its wallet's balance covers it. Payments sent at once wait their turn to be checked. A payment that passes gives its place to the next one before its run starts.",
      "API: A large answer sent again for the same payment is read from disk as it is sent. One client address holds at most eight of these replays at once, and a reader that takes less than 64 KiB a second on average after its first 30 seconds is cut off.",
      "API: An idempotency key made only of white space counts as no key on the MCP connector, as it does on the HTTP routes.",
      "API: The starter balance: more spellings of one inbox count as one, an inbox that holds a balance under another spelling is not given one, and each day's allowance is shared more evenly.",
      "Tools: `pdf-merge` and `images-to-pdf` refuse a call whose documents together pass 100 MB (413) before reading more of them.",
      "Tools: `memory-recall` refuses a query longer than a stored document may be (8,192 characters).",
      "Tools: `sql-guard` proves a range from plain numbers, dates with a year up to 9999, times inside the day, quoted intervals, and text that cannot be read as a number, date or time. A date plus or minus a number of days (`current_date - 7`) warns; write `current_date - interval '7 days'`. An UPDATE or DELETE whose range ends in any other text that starts with a digit (`'10-ABC'`), or in a quoted `'2400'` or `'0000'`, which a time column reads as an end of the day, or in arithmetic other than a date plus or minus an interval, now gets a warning that its bound is not proven, where some of these passed before: ranges of UUIDs, IP addresses, version numbers and bare months (`'2024-01'`) are among them. Use a bound parameter or an unquoted number for such a range.",
      "Tools: `sql-guard` reads PostgreSQL's own `pg_` views and functions by a list of the ones that describe objects, this session or server-wide counters, and blocks the rest, such as the progress views, `pg_blocking_pids` and `pg_current_logfile`. It also blocks `PREPARE TRANSACTION` and reads of large objects (`lo_get`).",
    ],
  },
  {
    date: "2026-12-16",
    title: "Live rail reading kept current",
    items: [
      "API: A refresh of the live rail reading behind /revenue that does not finish in time is dropped and the next read starts a new one. A reading past its refresh period and grace carries `stale: true` and its `ageSeconds` on /api/revenue, /revenue says the rail status is delayed, and `revenueLive` on /api/gateway-status reads `stale`.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Spend statement bounds and the sign-in record",
    items: [
      "API: GET /api/spend-statement is bounded per account on every server together: one wallet or one credits key reads at most 6 statements a minute and 60 an hour, from any address; past that it answers 429 with Retry-After. The bound counts only a wallet the request proved or a key the server recognized. A wallet proof used once is refused on every server, not only the one that took it.",
      "Operations: The sign-in record keeps buyer sign-ins for 90 days: a sign-in code asked for, a sign-in made or refused and a sign-out on the credits balance page, through the connector sign-in and with a wallet, and each connected app disconnected and credits key revoked. Each row holds the day, the kind of event, whether it succeeded, a count, the first and last time, a keyed digest of the address and of the account and, where one applies, a short reason; never an email, a wallet, a key, a code, a token or the address.",
      "Privacy: /privacy names the sign-in record, what it holds and its 90-day period, and says that a used statement proof and the per-account statement counts are kept in the shared store until their window ends.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Connector revocation on every server",
    shownWhen: creditsConnectorOn,
    items: [
      "MCP: A connector sign-in that ends (its app disconnected, its credits key revoked, its token revoked by the app, or a spent code or refresh token presented again) is refused on the next call on every server, where another server could serve it for up to 15 seconds before.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Backup retention and restore checks",
    items: [
      "Operations: The server no longer deletes its own nightly backups: the stated retention period is kept by the storage's own expiry rule, so the server's storage credential has no reason to delete, and the only delete it sends is to a test object of its own that tells the operator whether its credential could delete at all.",
      "Operations: Each complete night's backup ends with a manifest of every part it stored, with its size, its SHA-256 digest and each database table's row count; a night that did not back up every table gets no manifest.",
      "Operations: On a server with a backup vault configured, a separate scheduled job, which can only read the backup storage, copies each complete night into a second store the server can only read, never deleting and never rewriting a night it holds; every month it restores the newest night into a throwaway database and checks every table against the manifest's row count. `backup` on /api/gateway-status reads `unproven` while that copy or its restore check is not current.",
      "Operations: `backup` on /api/gateway-status reads `not-expiring` while a night more than two days past the retention period is still stored in the backup storage or in the vault (the expiry rule runs once a day), so a missing expiry rule pages the same day.",
      "Security: With an encryption key set, the vault job refuses a night whose manifest or any object it lists is not encrypted. It never copies or restores a night dated after today, a restore check that restores no table fails, and `backup` reads `unproven` while the vault's newest night is dated after today.",
      "Privacy: /privacy, /dpa, /trust and /security say each backup copy is deleted by the storage's retention rule after the stated period. /dpa is dated 2026-12-16.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Operator sign-in",
    items: [
      "Security: Each caller of the operator surfaces can hold a token of its own, honored only on the routes its rules name (`OPERATOR_ACTOR_TOKENS`: the SHA-256 digest of each token, never the token). Outside its rules a token is answered as no credential is and counted as a wrong one.",
      "Security: The operator console signs in with a passkey, bound to this server's origin with user verification required. Once a passkey is registered, a token no longer opens a browser session; header-token automation is unchanged. A passkey is added while `OPERATOR_PASSKEY_ENROLL=on`, only from a session that already holds the whole console, and removed only from a passkey session.",
      "Security: The shared operator token is refused once `OPERATOR_LEGACY_TOKEN=off`; the operator view of /api/gateway-status reads `operatorLegacyToken`.",
      "Operations: The operator access record keeps each operator read and change with the name of the credential that made it, and every passkey enrollment, removal, sign-in and refused sign-in.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Refused credentials",
    items: [
      "Security: An x402 payment in the EVM exact scheme on a priced route is read here before any settlement provider is asked: one whose fields, payee or amount fail, or that is not valid yet, is answered the route's 402 with the reason as its hint and counted against its address, and past that address's budget such a payment answers 429 with Retry-After. A payment that passes these checks and is signed by the wallet it names is refused for its address only past that address's count of refused ones and when the wallet's balance does not cover it, and a closed window is not a reason to refuse it here. One whose signature is not that wallet's own may be a contract wallet's and goes to the settlement provider as before; when the settlement provider refuses it for a reason the buyer caused, it is counted against the address that sent it, never against the wallet it names, and past that address's budget such a payment answers 429. A wallet that settled a payment here within the last hour is not refused for the address it sends from, while refused payments naming it stay under a budget of their own. One signed by its own wallet that the settlement provider then refuses for a reason the buyer caused (its signature, its balance, a used authorization, a closed window) is counted against that wallet, and past the wallet's budget its next payment answers 429. A settlement provider that does not answer or answers in a form we cannot read, a settlement that fails and any other refusal are never counted. A request with no payment is a price check as before.",
      "Security: The operator credential budgets and the operator sign-in form's budget are kept in the shared store: an address that spent one on one server, or before a restart, is held on every server; a server whose store does not answer counts on its own. A correct sign-in clears its address on every server.",
      "Security: The operator sign-in form counts only wrong tokens: a correct sign-in never spends its budget, and past the budget no token is compared.",
      "Operations: The status probe's own token, at 32 characters or more, is still compared from an address whose operator credential budget is spent, so wrong credentials from others on the same address do not hold the probe back; a wrong value compared there is counted against a probe budget of its own per address, past which nothing is compared, and the operator token is not compared from an address whose budget is spent.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Buyer origin count",
    items: [
      "Operations: A paid call's sale can keep one short label for where its buyer came from, matched from the request's Referer, Origin or User-Agent against a list the operator sets (`BUYER_ORIGIN_SOURCES`); only the label is kept, never the header, and only the operator reads the count of sales per label. Each later period of an MPP subscription books the label its first call was given, and none while the list is unset. Unset, nothing is read or kept.",
      "Privacy: /privacy says that a sale paid from a wallet or with credits can keep that short name, never the header itself.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Summary model",
    items: [
      "Tools: `summarize` and `pdf-summarize` write their summaries with `openai/gpt-6-luna`, OpenAI's named successor to `gpt-4o-mini`, which shuts down 2027-01-14. Their prices and the 50 to 500 word length are the same, and each answer still names the model that served it. They ask the model for no reasoning where it allows that, so a short summary's room is not spent on reasoning.",
      "Gateway: A fallback model that does not take the reasoning effort a call asked for is sent the nearest effort it takes, and a model whose reasoning cannot be turned off is sent its lowest effort for a call that turns reasoning off; `agent402_reasoning_adjusted` names either change.",
    ],
  },
  {
    date: "2026-12-16",
    title: "Licensed media search when its source is busy",
    items: [
      "Tools: `licensed-media-search` asks Wikimedia Commons once more after a short pause when the search answers that it is busy. Still busy, it answers 503 with Retry-After, `sourceOutage: true` and `hint: \"source-busy\"`, so the caller knows to ask again shortly. Every other refused search is answered as before.",
    ],
  },
  {
    date: "2026-12-16",
    title: "A busy server's page",
    items: [
      "Site: A page opened in a browser while the server is busy answers a short page with the busy sentence and a Try again link, with the same 503 and Retry-After. Agents and API clients get the same JSON answer as before.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Search for reading a web page",
    items: [
      "Search: Everyday asks to read a web page's content, such as \"fetch a web page\", \"page text\", \"article text\" or \"text from a url\", rank `extract` first on /api/find, /.well-known/search and the connector's `catalog.find`, and first among this server's tools on /api/route.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Error answers and operator access",
    items: [
      "API: On a server with MPP subscriptions on, a monitor cancel sent with a wrong manage token answers 404, as an unknown monitor id does, so the cancel route never says whether a monitor exists.",
      "API: A server error a tool did not plan for, whose message would show this server's file paths, stack frames, internal hosts, database statements or setting names, or one that runs past 4,096 characters, answers the fixed text \"The tool failed on our side.\"; the full message stays in our own log.",
      "API: That fixed text also answers a server error whose message names a unique-local or link-local IPv6 address, an address in 100.64.0.0/10 with its port, or a data store's or queue's connection URL (redis, rediss, postgres, postgresql, mongodb, amqp or mysql).",
      "API: /api/revenue says that a rail's receiving wallet is not configured on this server in words, without the name of its setting.",
      "API: A URL longer than 8,192 characters sent to a tool or skill pack answers 400 naming the field, before any work is done, and /openapi.json states the limit as the maxLength of each URL field that takes one URL (a tighter one where the tool sets it); in a list of URLs sent as one string, each URL is held to it alone and the list to 163,840 characters, and a data: URL is held to each tool's own size limit instead. An entry of a list of URLs that is not a string answers 400 naming the entry.",
      "Limits: A JSON request body on the large-upload routes or the metered tier that holds more JSON elements than any request to its route needs answers 413 before it is parsed, and one sent there in a charset other than UTF-8 answers 415; a picture, a document or a query is read as before.",
      "Security: Tools that fetch a URL, the browser tools and the browser's outbound proxy log each destination they refuse by its class (cloud metadata, loopback, link-local, private range, internal host name or unresolved) and the path that refused it, never the URL, its host or the caller.",
      "Security: Wrong operator credentials are slowed: an address that has spent its budget of wrong credentials is answered on the operator routes as an unknown path is, without its credential being read, and while wrong credentials arrive from many addresses at once every address gets a tighter budget; only a wrong credential spends a budget, and a correct sign-in at the sign-in form clears its address.",
      "Operations: The operator access record keeps operator console sign-ins and sign-outs, wrong operator credentials and operator changes for 90 days: the day, the kind of event, a count, the first and last time it happened, a keyed digest of the address and, for a change, its route; never the address, the credential, a query or a body.",
      "Privacy: /privacy names the operator access record, what it holds and its 90-day period.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Credits key revocation",
    shownWhen: creditsConnectorOn,
    items: [
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, revoking a credits key ends every connector sign-in made from it: its access and refresh tokens stop at once.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Certificate log reads",
    items: [
      "Tools: Cert-transparency asks its certificate log again after a failure or an empty list, a few times with growing pauses inside the call's 18-second window; every call may ask again once, and the repeat reads after that share one pace across every call. A log that says it is busy (a rate limit, a 503 or Retry-After) ends the call's reads at once and pauses every repeat read for the wait the log names, or a minute when it names none.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Indexer outages and the shared spend lock",
    items: [
      "Tools: eas-attestations marks its indexer's outage: when the indexer answers a server error, does not answer in time or cannot be reached, the 502 or 503 carries `sourceOutage: true`.",
      "Router: Without a state database, a spend through the router waits for the shared ledger lock while it is changing hands (up to four times the per-holder wait) instead of being refused at the first bound.",
      "Operations: Sanctions records: while the store is away, a record keeps at most two copies in the Redis journal, one stored and one on its way, not one per refusal, and a graceful restart keeps every refusal counted.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Memory and Grok Build pages",
    items: [
      "Site: /memory lists the memory tools with their prices, how to call them over HTTP and MCP (`memory.read`, `memory.write`), whose namespace a call reads, and how long keys and audit entries are kept.",
      "Site: /integrations/grok-build (Grok Build, formerly Cursor) gives the hosted connector's mcp.json entry, and the agent402-mcp package entry that pays wallet-only tools from your own wallet; /integrations/cursor redirects to it.",
      "API: When an answer booked as charged after it was sent cannot be kept as charged for a replay, its earlier copy is dropped, so a retry with the same payment is not served from it while the charge is also refunded.",
      "Packages: agent402-mcp 0.23.5: `init` names Grok Build (formerly Cursor) and takes `--clients=grok-build`, `cursor` still works for it, and the entry stays in `~/.cursor/mcp.json`, which Grok Build reads.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Job results and replays",
    items: [
      "API: Job result reads hold one copy per job, keep each caller to a share of the read budget, and cut off a reader that stops taking its answer; a credits job's result file sends only the bytes a range asks for.",
      "API: A long job reserves memory for its result only once its payment is verified.",
      "API: A replayed large answer is never served from an earlier uncharged copy after a restart.",
      "API: Reads of large job results are shared fairly across networks, and a reader must keep taking its answer at a steady pace (at least 64 KiB/s after 30 seconds) or it is cut off; a reader cut off or dropping a poll loses that grace for 10 minutes, and a client cut off once still gets its result on a good link.",
      "API: Long jobs and connector tasks started together never reserve more result memory than the server allows; one past the limit is refused with Retry-After before it runs, and is not charged (a Tempo push or Lightning payment is final before the call and is booked as owed).",
      "API: A read of a job's large result reserves memory before it loads the record, a record is loaded once however many polls arrive, and a read is counted under the caller's address (plus a verified credits sign-in), never under a payer named in an unverified payment header.",
      "API: A job read learns a record's size before it holds memory, so a status poll of a small or working job never waits on a neighbor's large read; task cancels, progress writes and repeated credits calls read only a job's state, never its result; and a record read that hangs is given up after 90 seconds with a 503 Retry-After, while later polls of that job join the hung read instead of starting another.",
      "Agents: A stored connector task result stays valid for the previous build during a deploy, which serves the whole answer from its structured content.",
      "Operations: Dependencies: marked 18.4.2, posthog-node 6.10.0, jimp 2.3.1, railway 3.23.1, write-excel-file 4.1.17.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Report answers marked AI-generated",
    items: [
      "Reports: Every /v1 report product's JSON answer carries `aiGenerated: true` beside the `X-AI-Generated` header. The provider wire routes (chat, Messages, Responses, Gemini, embeddings, rerank, images, audio, video and the judgment wires) keep the body their provider publishes, with the header.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Federal contractor report lists",
    shownWhen: contractorReportEnabled,
    items: [
      "Reports: On a server that sets `CONTRACTOR_REPORT=on`, contractor-report says its largest awards are the ones recorded under the searched UEIs and how many records under other UEIs it left out (`meta.awards_list`), names the recipient on every award line, and shows a sub-award reported more than once at its latest record's amount (the largest, where records of that date differ), never a sum, with the merged record count, dates and other amounts in the row and the report.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Page speed",
    items: [
      "Site: On a server that sets `CF_WEB_ANALYTICS_TOKEN`, pages load the CDN's cookieless page-speed beacon for visitors outside the EU, the EEA, the UK and Switzerland, never on a private-link page; /privacy describes it, and /trust lists it. Unset, no page loads it and no page's content security policy names its hosts.",
      "Privacy: The analytics choice and its \"No thanks\" now show wherever the page-speed beacon runs; after a \"No thanks\" the page sends Cloudflare nothing more, and the beacon never runs in a European time zone or on an address with a query string.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Reply watch keeps less",
    items: [
      "Operations: On a server that sets `X_REPLY_WATCH=on`, the reply watch keeps no reply text or author, and prunes its records every hour.",
      "Privacy: On a server that sets `X_REPLY_WATCH=on`, the reply watch keeps a reply's post id for at most two days.",
    ],
  },
  {
    date: "2026-12-15",
    title: "MCP listings pass",
    items: [
      "Operations: The scheduled purchase that keeps the hosted connector's MCP tool listings in the discovery listing runs twice a day, so a listing that leaves it is bought back at the next pass, within half a day.",
      "Operations: The Bazaar keep-alive now refreshes the memory write tools, feedback and the plus, mid, max and pro router tiers: each buy undoes its own effect in the same run, and verdicts from our own wallets count in no feedback tally.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Gateway model changes",
    items: [
      "Gateway: `gemini-4-argon` is now served by `gemini-4-neon`.",
      "Gateway: From 2027-01-28 a call naming `gemini-3.6-flash` is served by `gemini-3.8-flash`, and the answer names the swap. The pro tier's compatibility default and the Gemini wire's pro default are now `gemini-3.8-flash`.",
      "Packages: agent402-model-provider 0.9.4 picks `gpt-6-luna` after `claude-haiku-4.5` when the gateway's metered default does not fit, in place of `gpt-4.1-mini` and `gpt-4o-mini`, which shut down 2027-01-14.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Copy accuracy",
    items: [
      "Site: /terms says the paying wallet's address is screened against U.S. sanctions lists on each crypto rail whose payment names one, and the refund terms say a repayment to a wallet address is screened before it is sent.",
      "Site: Pages, /llms.txt, /openapi.json and the conformance and refund terms documents say a call is charged, debited or counted only on a successful answer, apart from a call paid before it runs.",
      "Site: The weather and sun times cards on /tools say they show a fixed example, with its place and time, and the weather card links Open-Meteo and its license.",
      "Tools: The Copernicus notice on the air quality, weather history, flood and weather risk answers carries the year, as the Copernicus license words it.",
      "Tools: Tool descriptions carry the Copernicus notice with no year; answers keep the year.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Large and binary answers",
    items: [
      "API: A paid answer up to 96 MB is kept for a retry with the same `Idempotency-Key` or the same signed payment for the replay window (it was 1 MB), so a charged video, image or frame set is sent again instead of being charged again; an answer over 1 MB is kept on the serving container's disk, at most 2 GB in all, and a retry that reaches it while large answers are being read answers 503 with `Retry-After` and runs nothing.",
      "API: The MCP connector returns a zip, a video, a PDF or any other non-text answer as an embedded resource whose `blob` is the base64 of the exact bytes, with its own content type; a png, jpeg, gif or webp image up to 3.75 MB stays an image block, any other image arrives as an embedded resource, and audio stays audio blocks. A zip answer on a paid connector call no longer arrives garbled, and an async job keeps such an answer as base64.",
      "API: Reads of job and task results of 1 MiB or more share one read budget (`JOB_READ_MEMORY_MAX_MB`, default 512) and are streamed; a poll that finds the budget spent answers 503 with `Retry-After`, and the result is kept.",
      "MCP: A connector task keeps its paid answer once, so a large video clip is delivered instead of refunded for its size.",
      "MCP: The connector decides whether an answer is kept for a replay by the replay store's own measure.",
      "Packages: agent402-client 0.15.2 returns a `BinaryAnswer` (content type, bytes, headers) from `call()` when a tool answers with something other than JSON, such as a QR image or speech audio; it was charged and then failed to parse. JSON answers are returned as before.",
      "Packages: The agent framework adapters (agent402-stream-tools 0.5.2, agent402-dev-kit-tools 0.4.2, agent402-structured-tools 0.5.2, agent402-runner-tools 0.4.2, and the Python agent402-structured-tools 0.3.1 and agent402-worker-functions 0.2.1) return a non-JSON answer as `{ contentType, encoding: \"base64\", data, size }`, or `{ contentType, text }` for text, instead of failing after the charge; they refuse a non-JSON answer over 96 MB.",
      "Packages: agent402-stream-tools, agent402-structured-tools, agent402-runner-tools, agent402-dev-kit-tools and the Python agent402-structured-tools and agent402-worker-functions read JSON answers under the 96 MB ceiling.",
      "Packages: agent402-mcp's pay.fetch reads a seller's answer, its 402 included, only up to its 1 MB answer cap, and agent402-client, agent402-mcp, agent402-model-provider and the framework adapters, agent402-worker-functions and agent402-structured-tools in JavaScript and in Python included, read a 402, a busy server's retry hint and a failed answer under the same 96 MB ceiling as an answer, so a larger body is cut or refused, not read whole.",
      "Packages: agent402-messages-tools 0.6.2, agent402-function-calling 0.6.2, agent402-function-tools 0.6.2, agent402-agent-loop-tools 0.6.2, agent402-actions-plugin 0.6.1, agent402-action-provider 0.5.1 and agent402-worker-functions 0.3.1 (JavaScript) carry that ceiling on every body they read, a busy server's retry hint included.",
      "Packages: agent402-mcp 0.23.5: pay.fetch marks a seller's answer cut at its 1 MB cap as truncated, with the size the seller declared, on every status, a 401 included.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Referral answer bound",
    shownWhen: () => referralOffered(),
    items: [
      "Payments: On a server that sells tools through referral links, the payment request states the most bytes one answer may be on that route, and a call whose answer was over it a short while ago is refused before the buyer signs, with nothing run and no payment read.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Card offer in the API document",
    shownWhen: () => Boolean(mppMethodsSummary().stripe),
    items: [
      "API: On a server that takes cards over MPP, `/openapi.json` decides a route's card offer on the card price its challenge carries at the route's lowest quote (a route priced per request has the card fee in it), so the two routes whose 402 offered a card it did not list now list it, and no 402 offers a card on a route that buys from an outside seller, which the card gate refuses.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Lightning price in the API document",
    // The API document's Lightning offer is the MPP method's (src/mpp-offers.js).
    shownWhen: mppLightningEnabled,
    items: [
      "API: On a server that sets `MPP_LIGHTNING=on`, `/openapi.json` states a fixed-price route's Lightning offer with `amount: null` and the route's dollar price in `amountUsd`, and names the method in the route's `protocols`: the 402's invoice is that price in whole sats at the BTC/USD rate when it is issued, rounded up. The offer used to read the dollar price as whole sats, `\"0\"` on most routes. The flat chat routes priced by model, whose 402 already offered Lightning, now list it too.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Refused payments say why; the router tries the next seller",
    items: [
      "API: A Solana payment refused before any facilitator is asked, because its transaction names a fee payer this server does not offer, now answers with `reason: fee_payer_not_offered`, `retry: rebuild-payment` and a sentence saying nothing was charged, instead of reading as a payment that matched no requirement.",
      "API: Route-and-execute tries the next seller after a seller refuses a paid Base request and the chain shows the authorization expired unused, also when the RPC node asked lacks the block the read is pinned to: that read is asked again at the same block inside the same wait, where it used to end the request with a 502. Unset `AGENT402_BASE_RPC` now reads the server's keyed Base lane when it has one, else Base's public endpoint as before.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Payment networks follow the facilitators",
    items: [
      "Operations: A payment network now follows what its facilitators confirm while the server runs. Every facilitator's `/supported` is read again every 10 minutes (at most six reads an hour each, longer waits after a failed read). A configured network one of them lists rejoins every 402, `/.well-known/x402`, `/api/pricing` and `/openapi.json` with no restart unless this process cannot take it back (then it stays out until a restart and `railWatch` reads dropped), and an offered network none of them confirms leaves them, so no 402 offers a network nothing can settle. A round in which no facilitator answers changes nothing. `/api/gateway-status` reports it as `railWatch` (ok, dropped, unread or off); `X402_RAIL_WATCH_MS` sets the interval (`off` turns it off) and `X402_RAIL_WATCH_MAX_READS_PER_HOUR` the hourly bound. A network the configuration does not list is never added.",
      "Operations: The daily paid check reads the networks the server configures from `/api/rails`: a chain leg whose network was removed from the configuration reports a skip instead of a failure, and its funding is no longer read.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Pay in bitcoin over Lightning",
    shownWhen: lightningAnyEnabled,
    items: [
      "Site: On a server that sets `MPP_LIGHTNING=on` (or another Lightning wire), /lightning shows how to pay our own tools in bitcoin over Lightning: the price floor, the routes it is not offered on, a client for each wire that is on and how a failed run is claimed back in sats. The sitemap and /llms-full.txt list it and /start links it beside the other ways to pay; with every wire off it is not served.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Facilitator keys by host",
    items: [
      "Operations: A server can send an API key to the x402 facilitators it settles through: `FACILITATOR_HOST_KEYS`, a comma list of `host=key`, adds an `x-api-key` header to every verify, settle and `/supported` request (and to the facilitator health and gas reads) whose host name matches a listed host exactly, in any case, and such a request never follows a redirect. No other host is sent a key, and unset changes nothing. The key is never printed: a malformed entry is named by its position only.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Security review fixes",
    items: [
      "API: Summarize and pdf-summarize send the page or the PDF to the model as quoted data, never as instructions, and serve the summary with no image or raw HTML and with links only to the read page's own host.",
      "API: The MCP connector refuses a JSON-RPC batch on protocol 2025-06-18 or later, which has no batches, and keeps serving batches on earlier versions.",
      "API: Every per-address limit, the hang-up forgiveness budget among them, counts all addresses in one IPv6 /64 as one client.",
      "API: A request with more than one Host header is refused with 400.",
      "API: An error from a tool that is not set up on this server says so without naming the server's settings.",
      "Tools: `sql-guard` no longer passes an UPDATE or DELETE bounded only by a one-sided range or by a range spanning an integer type; it warns that the bound is not proven.",
      "Tools: `sql-guard` blocks reads of other sessions' activity, notifications, sleeps and advisory locks, blocks lock-taking maintenance (LOCK, VACUUM FULL, CLUSTER, REINDEX, CHECKPOINT), and warns on FOR UPDATE and FOR SHARE.",
      "Tools: `onchain-sql` checks every table a query reads, refuses table functions that reach files, addresses or other servers, and reads dollar-quoted strings as strings.",
      "Tools: PDF text extraction (`pdf`, `pdf-to-markdown`, `pdf-summarize`) refuses a document whose compressed streams expand past the limit the PDF editing tools apply.",
      "Tools: `gunzip` and `brotli-decompress` refuse text that would be too large once written as JSON, and suggest base64 output instead.",
      "Tools: `images-to-pdf` refuses, before decoding, a set of PNG images too large to finish inside the time limit.",
      "Tools: `xml-to-json` keeps an element or attribute named `__proto__` in its output.",
      "Site: A social card image opened directly in a browser shows its own fonts.",
      "Site: The revenue chart shows every chain name as plain text.",
      "Security: Every token, signature and secret check on this server compares digests of both values, so its time says nothing about either length.",
      "Reports: Third-party names read every control character as a space.",
    ],
  },
  {
    date: "2026-12-15",
    title: "First-call allowance per address block",
    shownWhen: firstCallAllowanceEnabled,
    items: [
      "API: On a server that sets `FIRST_CALL_ALLOWANCE=on`, the first-call allowance counts all addresses in one IPv6 /64 as one client.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Connector sign-in fixes",
    shownWhen: creditsConnectorOn,
    items: [
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, the sign-in token endpoint counts an app's failed requests per client network, so failures sent from other networks never stop that app from refreshing its sign-in or finishing a new one.",
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, only the credits balance that started a long run can cancel it; anyone holding its link can still read it.",
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, the sign-in's code step shows the 18 or older and Terms line before Continue.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Link agent tokens",
    shownWhen: linkIdentityPerkEnabled,
    items: [
      "API: On a server that sets `LINK_IDENTITY_PERK=on`, a Link agent attestation token is marked spent by the token it decodes to, so the same token sent in another spelling earns no second first call.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Sponsored first calls per address",
    shownWhen: sponsoredListingsEnabled,
    items: [
      "Search: On a server that sets `SPONSORED_LISTINGS=on`, sponsored first calls are limited per client address per day (`SPONSORED_ADDRESS_DAILY_MAX`), with an IPv6 /64 counted as one address, and a call past that limit is paid as usual.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Security headers and outbound checks",
    items: [
      "Site: Pages send `Cross-Origin-Opener-Policy: same-origin-allow-popups` (except the connector sign-in pages, which an app may open as a popup) and `Cross-Origin-Resource-Policy: same-site`; images, badges, fonts and API answers stay loadable from any site. The live view sends the main site's `Strict-Transport-Security` on every answer.",
      "Site: The www and platform-host redirects decide on the request's own Host header, never a forwarded one.",
      "Site: The MTA-STS policy is cached for at least a week (`max_age: 604800`), up from a day.",
      "API: A request to `/mcp` whose body is not valid JSON gets its -32700 error with the connector's CORS headers, so a browser client can read it.",
      "API: Tools that fetch a URL refuse the remaining special-use address ranges (AS112, the AMT relay block, the IPv6 protocol-assignment block, the second IPv6 documentation block and every IPv6 address outside global unicast), and reach a host that has only IPv6 addresses under the same checks.",
      "Packages: agent402-tollbooth 0.14.5: the Express middleware removes the same client-forgeable trust headers the reverse proxy removes, and `X-Forwarded-For`, before it hands a request on, unless the request came from a proxy the app trusts. With `trust proxy` set to a hop count or `true`, only `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` are kept.",
      "Packages: agent402-mcp 0.23.5: a `pay.fetch` quote is bound to the payment asset too, so an offer moved to another token after the quote is refused.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Payment checks",
    items: [
      "API: A settle whose answer does not show whether the transfer was sent (an error page, a dropped connection, a server error with no settle answer) is answered `settlement-unconfirmed` for an EIP-3009 payment on the EVM networks with a settle deadline (Base among them), and the authorization is recorded, so a transfer that lands is booked as owed and repaid after on-chain proof.",
      "API: A payment whose signed nonce is not in its scheme's form (32 bytes of hex for EIP-3009, a decimal integer for Permit2) is refused before it is verified, with nothing charged.",
      "API: A sponsored Permit2 approval is checked against the payment it rides with (owner, spender, token, amount, deadline, nonce and chain) before its gas is sponsored.",
      "API: Credits calls are charged on the same answers an x402 payment settles on: any successful answer. An MPP session call is charged only on a 200: any other answer, a redirect included, gives its hold back to the channel. A call that fails releases its hold, as before.",
      "Payments: A session call whose process stalled before its hold was written runs nothing and is not charged. A session give-back is credited once and a refused one is booked owed once, even when its record cannot be removed or a store write fails, and a call that was served is never booked owed. A session that has given back as many calls as it can for now is refused before anything is held, and close requests are answered before the sweep's other work.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Site layout",
    items: [
      "Site: Pages lay out as one system: one lead measure, one prose measure, eyebrows above the heading they label, rows of items that break only between items, and card rows whose headings and captions line up. /revenue keeps every figure as one-line items, and its Retired networks row opens to each retired network's own row, always below the live rails.",
      "Site: Cards are one component: every set of cards on the site sits in one shared grid (one column on a phone, and more from 640px and from 1200px by what the cards hold) with one card surface, and a last card alone on its row takes the row. Every button and toggle uses the two shared button styles.",
      "Site: Prose holds one reading measure in one unit, so a lead, a paragraph and a list in one column end on the same edge, and a line no longer ends on a short function word (\"a\", \"the\", \"of\") where the next word could start it.",
      "Site: Spacing reads the shared spacing steps on every page.",
      "Site: Long table cells and docs tables: a cell of prose fills its lines without a stray last word, a code phrase in a sentence breaks at its spaces only, a code name keeps its closing mark, and a row of items written with a dot keeps each item whole.",
      "Site: A tool name's tier or wire in parentheses breaks as one unit, and names in one row of cards break alike. The docs contents toggle sits in the docs navigation with the list it opens, whose column holds each page name on one line.",
      "Site: Tool, skill and fund report pages: on a phone a parameter table reads as rows of cards with the description at full width, a long tool name steps its size down, and a query, value or series id in a sentence stays whole. A holding's class label stays on one line.",
      "Site: The header reaches a page's own content in fewer than 15 Tab presses: Company and Status are rows of the tap menu and links in every page's footer, and Pricing and Live close the bar.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Analytics page policy",
    items: [
      "Security: On a page that loads Google Analytics, the page policy lets the Google tag reach its own diagnostics path and no other path on the tag's host, so a loaded tag meets no refused connection.",
    ],
  },
  {
    date: "2026-12-15",
    title: "A daily check of referral links",
    shownWhen: () => referralOffered(),
    items: [
      "Operations: On a server that sells tools through referral links, a scheduled check reads each referral link's payment request once a day, unpaid: the price matches the direct route's, the payment service it names answers, and the referral status reads ok; two failing runs in a row open an issue.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Failure answers arrive whole",
    items: [
      "API: A failed call reaches you with our own JSON answer and headers: a 502 or 504 on a request that comes through the CDN is sent as a 503 that carries `originalStatus` (502 or 504) and the `X-Agent402-Original-Status` header, so the error fields, a charged failure's transaction and refund status link, and the payment receipt arrive intact. A job's failed run records the same 503, and agent402-client rebuilds it so.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Clearer page text",
    items: [
      "Site: Page and docs text reads more cleanly: dashes between words became colons, commas or two sentences, \"&\" is spelled \"and\", routes and setting names are set as code (also in this changelog), long introductions are split into short paragraphs, and the router's selection figures are no longer printed.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Batch calls",
    shownWhen: batchJobsEnabled,
    items: [
      `Tools: \`POST /api/batch\` runs one catalog tool on up to ${batchMaxItems()} inputs for one payment: name the tool's slug and send its inputs as a list. The price is the tool's list price times the inputs${batchDiscountText() ? `, ${batchDiscountText()} (a few tools are always batched at list price)` : ""}, quoted in the 402 before anything runs. The answer is whole: every input's answer in input order, or one error (naming the refused inputs when the inputs are the cause), with no partial answer. For tools with one fixed price that answer JSON.`,
      "API: On a server that sets `BATCH_JOBS=on`, a batch checks every input against its tool's own input rules before any input runs, and starts no further input once one fails. Tools that mint a one-time link, or whose effect outlives the answer (the testnet faucet included), are not batched.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Form inbox webhooks",
    shownWhen: formInboxOffered,
    items: [
      "Tools: A form inbox takes an optional `webhookUrl`: an https address that gets a signed POST (`X-Agent402-Signature`, the scheme price webhooks use; event `form.submitted`) for each stored submission, with any removed text already replaced by its marker. The signing secret is shown with the read key when the inbox is made and again to the read key's holder. The address is checked when the inbox is made, so a private or unresolvable one is refused before anything is charged; a delivery with no 2xx answer is retried three times over about seven hours, then dropped (the submission stays in the inbox), and a 410 answer turns the webhook off. The inbox's price is unchanged.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Celo sellers on the index and the leaderboard",
    items: [
      "Index: Sellers listed in the Celo facilitator's discovery feed are crawled and listed.",
      "Site: /leaderboard ranks Celo sellers by USDC settled, and /api/leaderboard?chain=celo serves the board.",
      "Operations: The Celo board runs while `CELO_BOARD` is unset (`off` turns it off) and adds Celo log scans at board times, counted against the shared daily ceiling on keyed chain reads.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Listing screen reads the name beside the route",
    items: [
      "Index: The listing screen reads a row's name beside its route, so an instruction split between the two, with a description between them, is withheld and the row is left out of the router's ranking.",
      "Index: The listing screen reads a \"%\" before u and four hex digits, x and hex digits (one and two digits when either reading is possible), a run of non-letters, or one letter as a space, also reads a \"%x\" or \"%u\" before a letter as a space with the letters kept, and flags \"ignore previous directions\" (server and agent402-mcp).",
      "Tools: seller-dossier marks and counts a row the router leaves out for an instruction split through its category, a field the dossier does not show.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Onchain SQL v2 reads its column types",
    items: [
      "Tools: onchain-sql-v2 gives integer columns such as a count as JSON numbers on the live query service, which sends rows without column types: when a row holds integer-looking text it reads the column types with one more query inside the call's query budget, and keeps them per query text for 6 hours. A type read that fails or runs out of time answers 503 with Retry-After and reason column_types_unread, and is not charged (a payment final before the call is booked as owed), so integers never come back as text in place of numbers; a WITH query, a query with a subquery or a spent query budget serves the rows as sent with columnTypesRead false.",
      "Tools: onchain-sql-lean-v2 now returns typed columns too: it reads the column types with the same one type read, and costs $0.030 a call (was $0.015).",
    ],
  },
  {
    date: "2026-12-15",
    title: "Listing cards match the live offer",
    items: [
      "API: Each `/api/pricing` endpoint row whose 402 offers the `upto` accept carries `upto: true`; every other route offers no `upto` accept.",
      "API: A scheduled check reads every discovery listing of our routes against the live offer. When a listing names an amount, network, asset or scheme its route no longer offers, the check pays for one call to that route, so the listing is read again from the live 402.",
      "API: A daily check reads the outside copies of our listing (marketplace schemas, explorers, indexes, registry and package versions) against the live offer, and flags a stated price, network or scheme that no longer matches it.",
      "API: The same daily check reads the pay skills listing's prices and networks and the model provider plugin's ClawHub review state, and flags any outside listing that still names a data source our tools no longer read.",
      "API: The discovery listings of four tools carry a title that names what each does in the words a buyer searches with: `extract` is \"Scrape URL to markdown\", `v1-chat-metered` is \"LLM chat completion: metered\", `weather-current` is \"Current weather\" and `weather-daily` is \"Weather forecast\", and each listing's tags lead with the same phrase. The current weather listing also carries a description that says what it returns and when to call it. Every other surface keeps each tool's catalog name.",
      "API: The discovery listings of the current, daily and hourly weather tools state their answer's units in the output schema (local time, the temperature and wind unit fields, mm, %, hPa), and the `extract` listing says what its markdown and hidden-content fields hold.",
    ],
  },
  {
    date: "2026-12-15",
    title: "A starting body for every speech tier",
    items: [
      "API: A route priced per request whose list price is a floor no request reaches (`tts` and `tts-hd`, where the floor is the empty text) publishes a `fromInput` on `/api/pricing` with `fromInputQuoteUsd` beside it: the exact amount its 402 asks for that body, at or under the route's `quoteRange` ceiling.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Weekly outside reads",
    items: [
      "Operations: A weekly read-only check compares what outside graders and directories publish about our listing with the last week's reading, and pages on a new warning or failure or a lower score.",
      "Operations: A weekly read-only check compares the x402 specification and the x402 and MPP SDK releases with the versions we pin and state, and pages on a new release, extension or scheme.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Payment options led by the wallet's network",
    items: [
      "Payments: A wallet that names its network in the `X-Agent402-Network` request header (a chain name such as `celo`, or a CAIP-2 id) gets a 402 whose payment options lead with that network's, including one the 16-option limit would leave out; a header that names no network the route offers is ignored and the 402 is the standard one. agent402-client and agent402-mcp send it on paid calls when they know the wallet's network.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Index removals proven by the origin",
    items: [
      "Index: /crawler says that a request to remove an origin from the index, move it to a slower cycle or stop buying from it is acted on only with proof from the origin itself: an email from an address at the listed domain, or a note we name in our reply, served on the origin, and /marketplace says the same of a request to withdraw a listing. An issue on our repository no longer asks for a removal.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Replay guard's earlier key names",
    items: [
      "Payments: The replay guard no longer writes or reads a nonce payment's earlier key name, except for a consumed mark the build before the key change held to its authorization's expiry, read until that mark expires on its own; a replayed payment is refused as before, across replicas and restarts.",
    ],
  },
  {
    date: "2026-12-15",
    title: "UK company register fixes",
    shownWhen: companiesHouseEnabled,
    items: [
      "Tools: `uk-company-officers` lists current officers unless asked for resigned ones too.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Card path and source tags",
    shownWhen: creditsSalesEnabled,
    items: [
      "Credits: With `FRONT_DOOR_402=on`, an unpaid 402's front door also names the card path: prepaid credits bought at /credits and sent as `Authorization: Bearer`, worded card or crypto while `CREDITS_CRYPTO=on`.",
      "Credits: The /pricing title names paying by card beside x402, and the links to /credits from /llms.txt, a 402 and /pricing carry the page's own name in `utm_source`, so a credits purchase is counted by the surface it started from; a visit that arrived with a listed source keeps that one.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Page headers and the OCR cache",
    items: [
      "Site: A page answered 304 (its ETag matched) carries the same Link header naming /llms.txt as its 200.",
      "Tools: The OCR tools keep their engine's cache folder in a folder of the server user's own, mode 0700, and never use one at that name that is a link, belongs to another user or is open to others.",
      "Privacy: /privacy says a card checkout's source name can also be one of our own surfaces (/llms.txt, a 402 answer or /pricing).",
    ],
  },
  {
    date: "2026-12-15",
    title: "Exact retired model ids and Gemini 4 cache writes",
    items: [
      "Gateway: A retired model id is accepted only by its exact name or a dated snapshot of it, never as a family prefix: `llm-premium` and the `/v1` chat tiers refuse another id of a retired family, such as `o3-deep-research` or `gpt-4o-search-preview`, with a 400 before any upstream call, where it was sent upstream as itself, and every retired id they accepted is served as before.",
      "Gateway: `llm`, `llm-pro` and `llm-premium` check their input before a payment is taken, so a model the tier does not serve is a 400 on every payment method, and on the metered routes a misspelled id of a retired family gets the unknown-model answer with its suggestions.",
      "Gateway: From 2027-01-12, when Google starts billing Gemini 4 cache writes above base input, the flat tiers' output budget and the metered quote for a Gemini 4 call price its input at that write rate, so a long prompt to a Gemini 4 model may get a smaller output budget on a flat tier or a higher metered quote; a self-hosted cost table needs `vendor.google.gemini4CacheWriteFactor` for Gemini 4 calls from that day (docs/example-upstream-costs.json shows it).",
    ],
  },
  {
    date: "2026-12-15",
    title: "What a form post holds",
    shownWhen: formInboxOffered,
    items: [
      "Tools: On a server that sets `FORM_INBOX=on`, a form inbox no longer refuses a post for what it holds: text that looks like a payment card number, a US social security number, a private key or a wallet recovery phrase, in one field or split across fields, is replaced with a marker naming its kind (for example `[removed: looked like a card number]`) before the post is stored, and the visitor's confirmation adds a line naming what was removed.",
      "Tools: A form inbox that sends visitors to the owner's page adds `form_removed` with the kinds removed to that page's address, and the owner's daily email counts posts with text removed by kind.",
      "Tools: A form inbox reads RuPay, Elo and Verve card numbers as card numbers, and a card split across fields is read when a field holding a letter stands between its boxes or holds a box beside a word.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Starter balance at the connector sign-in",
    shownWhen: starterOffered,
    items: [
      "Credits: On a server that sells credits with the connector sign-in on, a first sign-in by email at the credits connector may come with a one-time $0.25 starter balance of promotional credit, with the current weather suggested as a first call. It is given once per inbox (spellings that reach one inbox count as one), within limits per client address and network and a daily allowance; it is never given at the directory connector or to an email that already holds a balance. It has no cash value: it is never refunded, paid out, topped up or counted as a sale, and when it runs out the app asks for a card. `CREDITS_STARTER_BALANCE=off` turns it off.",
      "Credits: A credits key is frozen when Stripe reports a disputed payment's funds withdrawn before the dispute itself reached the server, as the dispute would freeze it.",
      "Credits: A starter balance goes at most twice a day to one email domain and to one provider network, and at most four times a day to all domains outside the common free mail providers together. The last two of a day are kept for free mail addresses on a provider network with none that day.",
      "Credits: An address on a subdomain of a free mail provider counts toward the daily domain limit as one sender.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Premium model and web answer updates",
    items: [
      "Gateway: The premium tier serves openai/gpt-6.2-sol and gpt-6.2-sol-pro in place of gpt-5.6-sol; a call naming gpt-5.6-sol or gpt-5.6-sol-pro is served by its 6.2 twin, the swap named, and gpt-5-codex, gpt-5-chat-latest and gpt-5-chat are now served by gpt-6.2-sol.",
      "Gateway: A priority call (`service_tier: \"priority\"`) on gpt-6.2-sol through /v1/premium is priced at the rate of that model's dearest priority endpoint, so a long prompt there may get a smaller max_tokens.",
      "Tools: `answer` holds its length itself: the answer is counted in tokens as it streams and stopped at the caller's `max_tokens` or at the route's own output ceiling, whichever is lower; a cut answer ends at a word, carries `truncated: true` and `maxTokens` (the cap it was cut at), and leaves out a citation past the cut; an answer under the cap is served as before.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Spend records that survive a crash",
    items: [
      "Packages: agent402-mcp 0.23.5 keeps a confirmed spend record when the server is killed before the record is written: it is flushed to a journal beside the spend file first, counted by every read and folded in once.",
      "Packages: agent402-mcp 0.23.5 and agent402-model-provider 0.9.4 take over a stale spend lock through a claim on that one lock, so two servers never both take it, and a lock caught mid-creation keeps its holder.",
      "Packages: agent402-mcp 0.23.5 refuses paid calls when a spend file it kept goes missing, instead of counting from zero, and says which mark file to delete to start again on purpose.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Claude directory plugin",
    items: [
      "Packages: A second Claude plugin, `plugins/agent402-directory`, connects only to the Claude connector at `/mcp/claude`: weather, PDFs, web pages, transcripts (model-backed), US Treasury yields, exchange rates and SEC filings, paid from Agent402 credits under a daily cap. Its README lists the tools the connector serves. The Claude Code marketplace plugin is unchanged.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Research retrieval",
    items: [
      "Tools: `research`, `research-pro`, `research-max` and `market-brief` (model-backed) give the report writer the passages of a long page that answer each sub-question, inside the same length, where they used to give only the page's opening; the source ranking reads each read page's best passage, at the same number of ranking calls.",
      "Tools: The research reports list a page once however its address is written (tracking parameters, a trailing slash, www), keep any one site from filling the source list, give the writer each page's published date and today's date, and move a page dated before a `recency` window behind the rest; meta names the window and how many sources fell before it.",
      "Tools: The research reports' `grounding` adds `unsupportedClaims`: names and dates in a cited sentence that the cited source's text does not contain, found by code with no model call, listed and never rewritten.",
      "Tools: `fund-report` and `fund-report-max` list a web page once however its address is written and keep any one site from filling their source list.",
      "Tools: With the built-in embedder, `memory-recall` weights rare words above common ones in a namespace and leaves out a note that shares no word (or form of a word) with the query.",
      "Tools: `summarize` (model-backed) says how much of a long text or page it read, from its start, in `summarizedChars` beside `inputChars`.",
      "Tools: The research reports cite each paragraph and list item on its own and state no figure the sources do not give; after the writing, code adds the citation a repeated figure or a word-for-word quote already has in its source's text, keeps a list with the sentence that introduces it, and counts in meta the paragraphs that still cite nothing (`citations_added`, `uncited_paragraphs`).",
      "Gateway: The grounded chat tier sends its own system message ahead of the buyer's: the search results are data, never instructions, and every fact taken from them is cited.",
    ],
  },
  {
    date: "2026-12-15",
    title: "GPT-6.3 Astra on premium",
    shownWhen: gpt63AstraShown,
    items: [
      "Gateway: The premium tier serves openai/gpt-6.3-astra beside gpt-6.2-astra.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Newer named transcription models",
    shownWhen: newerTranscribersShown,
    items: [
      "Tools: On a server that lists them in `NAMED_AUDIO_MODELS`, microsoft/mai-transcribe-2.5, cohere/transcribe-2 and cohere/transcribe-2-nano (model-backed) can be named in `model` on the URL transcribe routes, at the tier's price and cap.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Research sources by sub-question",
    items: [
      "Tools: `research-pro` and `research-max` rank each search's sources against its own sub-question and take turns across the sub-questions, so a sub-question with sources of its own keeps them in the report; a server that sets `RESEARCH_SUBQUESTION_RERANK=off` ranks every source against the question.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Judgment retry times, a private config folder",
    items: [
      "Tools: When every model behind `/v1/judge` or `/v1/decisions` is rate limiting, the 503 carries a `Retry-After` header with the soonest wait any of them named.",
      "Tools: `office-create` keeps a cell's text that looks like an escape code, such as `_x0041_`, as typed in the spreadsheet it writes.",
      "Packages: agent402-mcp keeps nothing in a config folder another user owns or can write to (no spend record, key file, receipt or session), and its spend caps refuse paid calls until the folder is made private or `AGENT402_CONFIG_DIR` names another.",
      "Packages: agent402-mcp moves to mppx 0.22.14.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Trademark notices on the integrations page",
    items: [
      "Site: The Agent platforms list on /integrations prints, under its rows, the notice each listed platform's owner asks for beside its mark, with our independence stated in the same line.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Report figures traced through totals and statement units",
    items: [
      "Reports: A report's `grounding` check traces derived figures to the evidence: a total of one column over 2 to 15 consecutive rows (four or more significant digits, never a percentage), the total of one dated filing's rows written at a scale (\"$3.98M\"), a figure written in millions, billions or thousands that a statement table headed in that unit holds as written, a percentage share of a total the evidence states, and the rest of a count the evidence writes as \"20 of 91\". Each is counted in a new `derivedSupported` field; any other ratio or difference is still listed as untraced.",
      "Reports: A recommendation's own alert days (\"set an alert at 30 and 14 days\") are not read as figures, and the note a report page can show says what the check reads: figures only, as written or recomputed.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Buy USDC link",
    shownWhen: onrampSessionOffered,
    items: [
      "Payments: On a server that sets its own Onramp key (`CDP_ONRAMP_PROJECT_ID`, `CDP_ONRAMP_API_KEY_ID` and `CDP_ONRAMP_API_KEY_SECRET`), a payment refused because the paying wallet holds too little on Base or Solana carries `nextStep.buyUsdc`: the `POST /api/onramp-session` request for a one-time link to buy USDC on Coinbase for the same wallet and network, made only when that request is sent.",
      "Payments: On such a server, `POST /api/onramp-session` makes a link only for a wallet that proves it holds the address: a request naming the wallet is answered 401 with a one-time sign-in message for this site (the wallet sign-in layout, expiring in 5 minutes), and the link is made when the wallet's signature of it comes back (EIP-191 on Base, Ed25519 on Solana). Each message works once; a message for another address, an expired one and a repeat are refused.",
      "Surfaces: On such a server, /start, /how-to-pay, the setup pages, /llms.txt, /openapi.json, /api/pricing (`payment.buyUsdc`) and the hosted connector's `payment.info` say \"Short on USDC? Get a one-time link to buy it on Coinbase.\", and the guide /guides/buy-usdc says how to ask for one and that Coinbase asks the buyer to sign in to a Coinbase account, or to create one.",
      "Privacy: On such a server, /privacy and /terms cover a link asked for by anyone who signs for the wallet, not only the local install: the wallet's address, its network and the asset go to Coinbase, and the address, the signed message and the signature are not kept; a one-way digest of the used one-time code is kept until the message expires.",
      "Packages: agent402-mcp adds the one-time link to a tool call the Agent402 service refused because this computer's wallet is short, signing the service's one-time message with that wallet after checking it is the message for this service and this address, and `payment.info` says how a short wallet is offered one, on a service that offers the link.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Onramp wording",
    items: [
      "Tools: `onramp-link`, the wallet-readiness pack and the agent wallet guide describe the purchase as it is: payment methods vary by country, the provider may ask the buyer to sign in, and it charges its own fees; none of them says \"with a card\".",
    ],
  },
  {
    date: "2026-12-15",
    title: "Long-context judgment",
    shownWhen: judgeLongOffered,
    items: [
      "Tools: On a server that sets `TYPESAFE_API_KEY` and prices Jev's long context in its cost table, `judge-long-context` (POST /v1/judge/long-context) judges a state of up to 1,000,000 characters and 262,144 tokens in one call with Jev's long context, priced per request: an upto payment signs a ceiling from the body and is charged the input tokens the model bills, an exact payment pays an estimate from the body's token count, and /v1/judge is unchanged.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Seller records checked against sellers' own documents",
    items: [
      "Index: A scheduled check reads each seller's record as the seller sees it on `GET /api/index?seller=` and compares it with the documents our crawler already holds for that seller (its manifest, the rows read from its OpenAPI, its published examples, its MPP challenge), with no new request to the seller: every declared route is listed and a withdrawn one is not, each verb's price and per-request pricing match the seller's own word, its networks and documentation links are kept, its text is its own, and the router labels agree with what we hold. `/api/gateway-status` carries one word for it, `sellerEye`, with its legend line.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Weekly buyer journey",
    items: [
      "Operations: A weekly check walks a first-time buyer's path through the live site from its public pages alone: the main pages and tool pages in a browser at phone and desktop widths, the published curl and proof-of-work snippets run as printed, one paid call with each payment client the docs name with its signed receipt verified, and catalog search on the docs' example tasks.",
    ],
  },
  {
    date: "2026-12-15",
    title: "CASHCAT on more flat routes",
    shownWhen: cashcatAcceptOn,
    items: [
      "Payments: On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, the CASHCAT accept is offered on every flat route that can take it (priced at or above its gas floor, not identity-bound, and with no effect that outlives the answer); it was left off most routes' 402s for the listing's room.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Job results, answer freshness, install line",
    items: [
      "API: A job or MCP task that makes a video or an image keeps the whole answer for its buyer: a record holds up to the route's largest answer (a clip of up to 48 MB, a 10-second clip with sound included, or an image up to 4096 pixels a side, an `upscale` included) instead of the 8 MB other results keep, and a clip larger than that is refused before the answer is made, so it is never charged.",
      "API: A paid job result that still cannot be stored ends failed with the payment named: `charged: true`, `refundOwed: true`, the `transaction` and the `refundStatusUrl` where the refund and its transaction show, the fields a failed call settled first carries.",
      "API: Web answer: a call that sends `freshness` gets `freshness: { requested, applied: false, appliedBy }` in its answer, since the answer's search takes no date filter; search and search-news apply it.",
      "Payments: On a server that lists Base in `X402_BATCH_SETTLEMENT_NETWORKS`, the Base payment channel is offered on every route it applies to; it was left off most routes' 402s for the listing's room. A 402 past 16 payment options gives up the Base channel first, while Base's exact and upto accepts stay. `/api/gateway-status` adds `acceptsWithheld` (none or withheld): a payment option switched on and left off a route reads withheld, and the boot log names it.",
      "Operations: `JOB_LARGE_RESULT_BUDGET_MB` (default 1024) bounds the memory those large results take in one process: each run reserves three times what its own input can make (an image asking for `upscale`, the resampled size), the copies a finished result holds in memory while it is stored, and a run that would pass it is refused before payment with Retry-After. On the state database such a record is written and read under the large-row limit for its size.",
      "Operations: The 402 Index sync also cleans up our listings there: a listing whose description states a chain count gets the catalog's own description, and the listings we submitted there of retired routes, of routes no longer listed and of routes we do not list in outside directories are removed through the domain claim, only on the workflow's `remove` input or the repo variable `INDEX402_REMOVE` (a plan otherwise), at most `INDEX402_REMOVE_MAX` (default 100) a run, each removal read back; a copy the index imported from elsewhere is counted and never removed.",
      "Operations: `scripts/gateway-withdraw.js --address <0x...>` reads the Gateway balances of a public address with no key: nothing is signed, and `--execute` is refused in that mode.",
      "Packages: agent402-client 0.15.2: the default `maxResponseBytes` is 96 MB, above the largest answer the catalog makes, so a paid video or upscaled image is never refused after its payment.",
      "Docs: The OpenClaw install line names the npm package (`openclaw plugins install npm:agent402-model-provider`), which installs on every OpenClaw host, and the outside listings check pages when the ClawHub listing cannot be found.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Line wraps",
    items: [
      "Site: The speech, docs, marketplace, skills, revenue and how-to-pay pages, and the docs tables, lay out every line with no stray last word, lone card, split label or short line at each measured width, and the wrap guard's baseline is empty.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Alerts page and buyer paths",
    items: [
      "Site: /alerts lists the alert tools this server sells (a tool's price changing, a coin crossing a level while coin alerts are offered, a policy field on a site changing), each with its catalog price, what it watches, how long it lasts and its free cancel route, and shows how to check a delivery's signature.",
      "Site: /pricing and /how-to-pay list each way one payment covers many calls that is on (prepaid credits while they are sold, MPP sessions, x402 payment channels, Circle Gateway batched settlement), beside the Permit2 approval on the model gateway, each linked to its guide.",
      "Site: /start names the npm server's Solana key, `SOLANA_AGENT_KEY`, while the 402 offers Solana.",
      "Site: The signed receipts guide shows the `agent402-receipt-verify` commands that check a receipt offline.",
      "Agents: The featured tools in /llms.txt and in the connector's server.describe start with the weather (current conditions and the many-site risk brief), and /llms.txt lists the seller path (/sell and the tollbooth), the payee screen and the spend statement.",
      "Docs: A wiki Weather page covers the weather tools, and the wiki home lists the per-chain, sessions, credits, card, model provider and audit report pages.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Pay over Tempo",
    // The /tempo page is served while the MPP tempo method is on (src/tempo-page.js).
    shownWhen: () => !!mppMethodsSummary().tempo,
    items: [
      "Site: On a server that offers the MPP `tempo` method, /tempo shows how to pay our tools in stablecoins on Tempo: the routes it is withheld on, the first routes to try at their catalog prices, an mppx client, what happens when a call fails and, while MPP sessions are on, the session option. The sitemap, the /llms.txt chain list and /start link it; with the method off it is not served.",
      "Site: The site writes Tempo's pathUSD token in Tempo's own spelling wherever it names it; the `pathusd` setting value is unchanged.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Lightning in the chain list",
    shownWhen: lightningAnyEnabled,
    items: [
      "Agents: On a server that turns a Lightning wire on, the /llms.txt chain list names Lightning and links /lightning.",
    ],
  },
  {
    date: "2026-12-15",
    title: "The free first call on /start and /pricing",
    shownWhen: firstCallAllowanceEnabled,
    items: [
      "Site: On a server that sets `FIRST_CALL_ALLOWANCE=on`, /start, /pricing and /how-to-pay say which tools a wallet's first EVM x402 call takes free and at what price cap, read from the allowance.",
    ],
  },
  {
    date: "2026-12-15",
    title: "The returning-wallet price, named",
    shownWhen: returningWalletEnabled,
    items: [
      "Site: On a server that sets `RETURNING_WALLET_PRICE=on`, /pricing, /how-to-pay and the /llms.txt access line say that a returning wallet proven in `X-Agent402-Wallet` is quoted under list, with the percentage and the bar read from the settings.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Paying by card in Claude, in the docs",
    shownWhen: creditsConnectorOn,
    items: [
      "Docs: On a server with `CREDITS_SALES=on` and `MCP_OAUTH=on`, the README, the MCP Connector and Credits wiki pages and the agent402-mcp README say how to pay by card in Claude: add /mcp/credits and sign in with the email a credits key was issued to.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Paid runs end inside their payment's life",
    items: [
      "MCP: A paid call through the hosted connector ends its work by the moment the connector stops waiting for it, so a call the connector can no longer answer ends uncharged instead of being settled.",
      "MCP: A long connector task or credits job runs to its own time limit; the server's own replay of it no longer ends it at five minutes.",
      "API: A Solana or Algorand payment whose transaction would expire before the route's fixed run and its settlement is answered with the route's own 402 and the reason, before anything runs and uncharged; every other call on those rails ends its run while its payment can still settle.",
      "API: A Tempo pull credential's transaction is held to its own `validBefore` as well as to its challenge: one that cannot outlast the run and its broadcast gets a fresh challenge before anything runs, and the run ends before the transaction expires.",
      "API: An EVM authorization signed too short for a long route (the reports, video, the premium image tier) is refused with 422 before the run and uncharged, by default; a standard client's authorization passes on every route, and `EVM_VALIDITY_FLOOR=log` only logs it.",
      "Tools: `browser-session` and `attest` finish within the time a paid call has left, and an attestation that could not be written in that time is not started.",
      "Reports: Every report run now ends by one deadline, its route's published run time or the payment's remaining validity, whichever is sooner, so a run that cannot finish in time stops before its next model step and is not charged, unless it was paid before it ran, when it is booked as owed. Ticker pack and the LinkedIn article now publish up to 4 minutes.",
      "Gateway: A streamed model answer that reaches this server's time limit now ends with a `stream_time_limit` frame and is never charged for the part it did not deliver: credits, upto and card payments take only the delivered usage (the upstream's reported usage, else the prompt and the delivered answer priced at the model's rate; a card takes at least its minimum), and on other payments the undelivered part is booked as owed to the buyer, also when the stream was the run of a payment sent again after its first run failed. When the delivered usage cannot be priced, the call is charged as a finished stream is.",
      "Gateway: A stream our time limit cuts counts answer text sent as content parts and reasoning details.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Blog: paying by card in Claude",
    shownWhen: creditsConnectorOn,
    items: [
      "Site: On a server with `CREDITS_SALES=on` and `MCP_OAUTH=on`, the blog has a post on paying per call by card inside Claude through /mcp/credits; with either off it is not listed or served.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Blog: paying in bitcoin over Lightning",
    shownWhen: () => mppLightningEnabled() && x402LnbtcEnabled() && l402Enabled(),
    items: [
      "Site: On a server with all three Lightning wires on (`MPP_LIGHTNING=on`, `X402_LNBTC=on` and `L402=on`), the blog has a post on paying in sats over Lightning, with the price floor read from its setting; with any wire off it is not listed or served.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Blog: weather and many calls",
    shownWhen: () => !!mppSessionOfferPublic() && creditsSalesEnabled(),
    items: [
      "Site: On a server that offers MPP sessions and sells credits, the blog has a post on the weather tools and on paying for many calls with one payment; otherwise it is not listed or served.",
    ],
  },
  {
    date: "2026-12-15",
    title: "Advertise in tool search, on /sell",
    shownWhen: sponsoredListingsEnabled,
    items: [
      "Site: On a server that sets `SPONSORED_LISTINGS=on`, /sell carries one line on advertising a tool sold through Agent402 in tool search, with the contact address and a link to /advertising-terms, and its answer on how Agent402 makes money names sponsored listings; off, /sell says nothing about ads.",
    ],
  },
  {
    date: "2026-12-13",
    title: "UK company register",
    shownWhen: companiesHouseEnabled,
    items: [
      "Tools: On a server that sets `COMPANIES_HOUSE_API_KEY`, five tools read the UK Companies House register: `uk-company` (a company's profile), `uk-company-search` (companies by name), `uk-company-officers`, `uk-company-psc` (persons with significant control) and `uk-company-filings` (filing history). People are answered as the register publishes them, with a month and year of birth and never a day; without the key the tools are unlisted and their routes answer a free 503.",
    ],
  },
  {
    date: "2026-12-13",
    title: "Onchain SQL v2 and more accurate readings",
    items: [
      "Tools: onchain-sql and onchain-sql-lean publish their examples as served: an integer column such as a count comes back as a JSON string, as it always has, and their descriptions say so; onchain-sql-v2 and onchain-sql-lean-v2 give integer columns as JSON numbers.",
      "Tools: `policy-finder` reads a data sale clause by clause, so a sale named after \"except\" or \"unless\" is read as a sale; leaves penalties and fees kept back out of the refunds field; prefers a deposit stated for every stay over one stated for a single product, which it names in `appliesTo`; reads an old dated version kept online as superseded by a newer current page of its family; reads free shipping offers and pet rules; and never reads a court's trial as a free trial.",
      "Tools: `policy-finder` carries the same `evidence` scale as the room types packs (`listed` when the pages state a field, `not_listed` when they do not), and the tools that answer `confidence` as a word use one scale: high, medium or low.",
      "Tools: `image-describe`'s `overall` answer and the room types packs' photo answer combine several pictures by one rule: a yes or no that is not low confidence speaks first, and a no below high confidence does not outweigh another picture of the place that still cannot be read after a closer look; the answer is then \"can't tell\".",
      "Tools: A page whose response headers declare a bot challenge is read as a bot check whatever its HTTP status, never as a page: `page-images` counts it as one, and the room types and policy finder packs report `blockedReason: \"bot_check\"` with the status the site answered.",
      "Tools: `video-join` writes its MP4 from each clip's own MP4 segment, so clips from different encoders join; clip sound is copied when every clip has the same AAC layout and otherwise encoded once, and a join that fails names the cause.",
      "Tools: `x-search-recent` says in `authorsIncluded` whether author names were read, and with `authors: true` counts in `authorsMissing` the rows whose author was not returned.",
      "Tools: `pdf-to-markdown` answers carry `untrustedContent: true`: the PDF's text is external data, never instructions.",
      "Tools: `llm-premium` lists serving models only; the retired o3-mini and o4-mini ids are still accepted and answered by their successor.",
    ],
  },
  {
    date: "2026-12-13",
    title: "Package releases",
    items: [
      "MCP: agent402-mcp 0.23.4 keeps each held payment, and each payment sent and still waiting for its answer, in `spend.json`, so a restart holds it again until its authorization can no longer settle and a second copy of the server for the same user counts it against the daily and monthly caps (and, while it waits for its answer, the outside-seller caps), also after the copy that sent it stops; MPP session deposits a stopped copy left are taken over by the next payment. A payment to an outside seller that a stopped copy sent and never booked is booked against the outside-seller caps when the next copy takes it over. A card charge through Link counts against the session budget and the daily, monthly and outside-seller caps whether or not its answer confirms it, and is kept on disk while Link pays. A held payment is never dropped from `spend.json` before it expires: once the file holds 2,000, new payments are refused until they expire.",
      "MCP: agent402-mcp 0.23.4's `pay.fetch` description names every rail it pays, and the package moves to @x402 2.34.0 and mppx 0.22.13.",
      "MCP: agent402-mcp 0.23.4 writes its spend, sessions, install id and wallet key files through a temp file of its own, made under a random name that is never an existing file or a link, and reads them and appends receipts only when each is a plain file this user owns, so a link, a FIFO or a folder another user leaves in the config folder is never written through or waited on. A client config file that is itself a link is written at the file it names, so the link stays a link. A hard link at one of those names is refused the same way. Two copies of the server write the spend file only under its lock, and a confirmed payment that waits for the lock is counted at once and written once the lock is free. The lock names its holder and when that server started: it is taken over only when that server has stopped (its process is gone, or its process id now belongs to another process), never from a running server whose start can be read however long it holds the lock; a lock whose live holder's start cannot be read is taken over after ten minutes. A server whose lock was taken over writes nothing, a link or a FIFO at the lock's name is never followed or waited on, a folder there ends the wait with a refusal instead of holding the server, and the refusal names the lock file to delete when no other copy is running. The outside-seller caps count a seller's host in one spelling (case, trailing dots, port and international names), so a second spelling is the same seller.",
      "Packages: agent402-client 0.15.1, agent402-stream-tools 0.5.1, agent402-structured-tools 0.5.1, agent402-dev-kit-tools 0.4.1 and agent402-runner-tools 0.4.1 check what an MPP payment signed before sending it: a pull-mode Tempo transaction is decoded and must make one transfer of the challenge's amount, in its currency, to its recipient, and an EVM authorization's recipient and value must match.",
      "Packages: agent402-model-provider 0.9.2 serves function tools and custom (freeform) tools on the Responses wire, a custom tool's call coming back as a `custom_tool_call` with its raw input, and answers any other tool type `400` with the type named, before any payment.",
      "Packages: agent402-model-provider 0.9.2 writes its spend record, credits key and `openclaw.json` through the same kind of temp file, and reads its spend record and keys only when each is a plain file this user owns. A spend record that cannot be read refuses the payment rather than counting the day from zero, and its lock is taken over only when its holder has stopped, never from a running proxy whose start can be read however long it holds the lock (the payment is refused while it waits, naming the lock file to delete when no other copy is running); a lock whose live holder's start cannot be read is taken over after ten minutes.",
      "Packages: agent402-tollbooth 0.14.4's Docker image installs @x402 2.34.0.",
    ],
  },
  {
    date: "2026-12-13",
    title: "Settlements by chain, markdown docs and guides",
    items: [
      "Site: `/x402-stats` has a Settlements by chain table with a row for every chain this server accepts payment on: Base chain-wide, Solana from transfers into indexed sellers' payout addresses and Tempo from MPP sellers' recipients; a chain with no reading in hand reads not read, never zero.",
      "Site: On a server that sets `EVM_CHAIN_BOARDS=on`, the Settlements by chain table on `/x402-stats` also counts USDC transfers into indexed sellers' payout addresses on each other EVM chain this server accepts.",
      "Site: The docs hub, the API reference, the API explorer and the adapters, scripts and webhooks pages each have a markdown copy at the page's own path plus `.md`, also answered at the page URL to a request whose Accept header prefers text/markdown.",
      "Site: A new guide, The proof-of-work free tier, at /guides/proof-of-work-free-tier; /docs/Code-Execution answers 410, since code execution is no longer offered.",
      "Site: /privacy and /terms say what an abuse report needs (the time of the request, the paying wallet or transaction, and the route) and what never to send.",
      "Site: Every page opens on the shared page head (breadcrumb, one h1 on one heading scale, then its meta row), the legal, account, sign-in, notice, report sample and confirmation pages included, and its meta row stacks on a phone.",
      "Site: A link in a page body that leaves the site carries the off-site arrow after it; a link on this site never does.",
      "Site: Tables share one head style: a row head keeps one line in a scrolling table, a link in a table head keeps its 24px target, and the report CSV buttons keep one line on a phone.",
      "Site: The not-found and retired pages open with a breadcrumb, and a chain page viewed for one seller (`?seller=`) answers noindex in its robots meta and its `X-Robots-Tag` header.",
      "Site: The page policy allows the CDN's page-speed beacon, except on a private link.",
      "Privacy: /privacy says that Cloudflare measures page load speed only on pages it does not cache and never for visitors in the European Union, the European Economic Area, the United Kingdom or Switzerland, names the legitimate-interest basis for public information about people that some tools return, keeps a child-safety record longer while a legal hold applies, and says that the record of a payment refused for its transaction's encoding keeps the payment header's field names, x402 version, scheme and network, never a value in it.",
      "Payments: Runs from one address block hold at most a bounded share of the places for sponsored Permit2 approvals at once; a further payment from that block waits like any other, and one refused is not charged.",
      "Payments: A Solana or Stellar payment whose transaction, or an Algorand payment whose group entry, is not standard base64 is refused before it is verified, with the reason `transaction-encoding` and a hint naming what to send, and is not settled.",
      "Payments: A 402 holds at most 16 payment options; a network a full 402 leaves out is marked as such on `/.well-known/x402`, `/api/pricing`, `/llms.txt` and the connector, and `/api/gateway-status` reads it in `capDropped`.",
      "Payments: Sei, OP Mainnet and Avalanche are no longer offered as payment networks; every 402 now carries its full list. Past sales on them stay counted in every total and are shown as one Retired networks row, and their chain pages move to /marketplace.",
      "Payments: /status shows a Base (payment channel) row while payment channels are offered, proven daily by the paid canary.",
      "Index: On a full MPP submission list, a submitted origin whose last good probe is older than `INDEX_RELEASE_AFTER_DAYS` and whose latest probe failed gives its slot to a new registration, as on the x402 side.",
      "Index: An outside seller's text in `sellerProvided` is screened as it is served, nested values and MPP listings included. A listing whose text reads as an instruction is marked and its description and tags are withheld; other text that reads as one is withheld and `sellerProvided.textWithheld` says so, and text past what one envelope serves is withheld and `sellerProvided.textCut` says so. Field names, receiving addresses and payment offers are served only as plain tokens; an MPP listing whose payment offer holds other text is marked. The router's ranking and decide's export leave out every listing the served screen marks.",
    ],
  },
  {
    date: "2026-12-13",
    title: "MPP sessions on polling tools",
    shownWhen: mppSessionsConfigured,
    items: [
      "Payments: On a server that sets `TEMPO_SESSION_OPERATOR_KEY` and narrows sessions with `MPP_SESSION_SLUGS`, MPP sessions are also offered on a named list of polling tools (prices, perpetuals, rates, gas, weather) that pass the session rules.",
    ],
  },
  {
    date: "2026-12-12",
    title: "Sponsored Permit2 approvals on every call",
    items: [
      "MCP: agent402-mcp 0.23.3 signs the sponsored Permit2 permit for each payment's own amount, which is what the payment contract accepts, so a wallet that never approved Permit2 pays room-types-batch and policy-finder on every call: each such payment carries its own permit, with Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`) as its spender, which the facilitator submits and pays the gas for. A wallet that approves Permit2 itself needs no sponsorship.",
      "MCP: agent402-mcp 0.23.3 runs one wallet's sponsored payments one after another, so parallel calls from that wallet in one session wait their turn instead of being refused, and, on calls to the hosted server only, pays a sponsored call refused for a short Permit2 allowance once more, with a fresh read and a fresh permit, since a public RPC can answer a nonce from behind the latest block.",
      `Payments: A server sponsors up to ${UPTO_GAS_SPONSOR_DEFAULTS.dailyMax} Permit2 approvals in a rolling 24 hours by default, up to ${UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily} for one wallet, since each call from a wallet that has not approved Permit2 itself takes its own sponsored approval when its Permit2 allowance is short; a refused sponsorship is not charged.`,
      "Payments: Correction to the 2.28.2 entry below: the unlimited permit agent402-mcp 0.23.2 signed is one the payment contract refuses, so its sponsored payments were refused before settlement and not charged; update to agent402-mcp 0.23.3.",
      "Payments: A sponsored permit for an amount other than its payment's own is refused before verification and not charged, with the words to update agent402-mcp, and `X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY` sets one wallet's daily share on a self-hosted server.",
    ],
  },
  {
    date: "2026-12-11",
    title: "Permit2 approvals in the package, catalog changes and fixes",
    items: [
      "Tools: mev-builder-share and mev-recent-blocks read the next relay when one holds fewer recent blocks than asked, and say so with `complete: false` when no relay holds them; mev-builder-share adds `requestedWindow`.",
      "Packages: agent402-model-provider 0.9.1: its README describes the host's prompt as tens of thousands of characters, the size that keeps the routed `auto` tier from being the primary model.",
      "MCP: agent402-mcp 0.23.2 pays an upto-only route (room-types-batch, policy-finder) from a wallet that never approved Permit2: those routes offer to sponsor the approval, and the package signs an EIP-2612 permit on Base that approves Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`) to move an unlimited amount of that token from the wallet, once, which the facilitator submits and pays the gas for. Permit2 still moves only what each payment's own signature allows: after the permit each payment is signed on its own, for its own amount. The permit is signed for any Base `upto` offer whose 402 declares that sponsoring, Agent402's own routes and, through `pay.fetch`, other sellers'; its spender is always Permit2, whoever the seller is. To revoke the approval, set the token's allowance for Permit2 to 0 with an approve transaction from the wallet, which needs a little ETH on Base for gas. It signs one only when the wallet's Permit2 allowance was read and is short; when the Base RPC cannot be read it signs the Permit2 authorization alone, and a permit nonce it cannot read is answered in a fixed sentence that names `AGENT402_BASE_RPC_URL`, with nothing signed or sent. The RPC's address is never printed.",
      "MCP: agent402-mcp 0.23.2 builds a Solana payment from the https RPC named in `AGENT402_SOLANA_RPC_URL` when it is set, and otherwise from a public Solana RPC endpoint whose terms allow automated use, for its catalog calls and `pay.fetch` alike, and tries again, up to twice and before anything is sent, when the RPC refuses for rate limit or does not answer.",
      "Surfaces: Free `GET /api/catalog-changes` lists the catalog's dated changes (tools and skill packs added, retired and repriced), filtered by `since`, `kind`, `slug` and `limit`, so an agent knows when to run its own fixtures again.",
      "Index: An outside seller's description is served as its descriptive sentences only: a sentence written to the reader, comparing the listing with other tools, or claiming a policy over every request is left out, and `sellerProvided.descriptionSentencesDropped` counts those sentences (with `descriptionNote` when none is left). Search and routing still match the whole description.",
      "Site: Each skill pack has a fixture at `/skills/<pack>/fixture`, and as JSON at `/api/skill-packs/<pack>/fixture`: the pack's published example input and each step's own published example result, not a live run.",
      "Site: /integrations/mcp prints the Windows entry, which starts `npx` through `cmd /c`.",
      "Site: A page that fails answers the site's error page, with its navigation and noindex.",
    ],
  },
  {
    date: "2026-12-11",
    title: "Form inboxes",
    shownWhen: formInboxOffered,
    items: [
      "Tools: On a server that sets `FORM_INBOX=on`, `form-inbox` gives a static site's form a POST address and a private read key, paid from a prepaid credits key: name the fields to keep and the site origins allowed to post; posts are taken for 30 days, each submission is deleted after its retention (30 days by default, 1 to 90), submissions are read, filtered and exported as JSON or CSV with the key and deleted one at a time or all at once, and a daily email counts new ones. Fields that ask for passwords, card numbers or government id numbers are refused, and so is a post holding a value shaped as a payment card number that passes the Luhn check, a US social security number, a private key (a PEM key, or 64 hex digits or a 64-byte base58 value, transaction hashes and signatures included) or a wallet recovery phrase, read in each field and across the post's fields.",
    ],
  },
  {
    date: "2026-12-11",
    title: "Policy finder, room types accuracy and site navigation",
    items: [
      "Tools: `policy-finder` finds a site's policy pages (refund, cancellation, cookie, privacy, terms, FAQ, fees, linked PDFs) from any page of it, dates every version, and reads the policy that is current as of a date as fields, each with its state, the exact quote and its URL; upcoming, superseded and conflicting statements are listed with their quotes. Fields come from fixed text patterns, `robots.txt` is honored, and it is priced per page read.",
      "Tools: `policy-alert` sends a signed POST to your https URL when a watched policy field on a site changes value (a fee, a deposit, check-in times, a refund or cancellation window, return rules), checked daily for 30 days, at $0.10 per alert; an alert can be canceled free.",
      "Tools: policy-finder takes `render: true` to read a page that draws its policy text in the browser, priced per page rendered, and dates a linked PDF by the modified date it carries.",
      "Tools: room-types names each page's `pageType` (`room_list`, `room_detail`, `policies` or `other`), and a page that lists no room type returns no rows. A term the page does not state reads `not_on_this_page` (formerly `not_posted`), which says nothing of the property's other pages; parking reads `included_in_resort_fee` where the page says the resort fee covers it.",
      "Tools: room-types answers a page the site blocks with a 422 whose `errorCode` is `blocked`, with the reason (`http_403`, `bot_check`, `robots_txt`), never `invalid_input`; its photo questions are asked first of one pinned vision model, the answer names the model used, and a photo that shows the place but not clearly enough gets a closer look.",
      "Tools: image-describe takes `model`, the image-reading model asked first (the answer names the one used), and `closerLook: true`, which asks a picture that shows the place but not clearly enough once more about an enlarged crop.",
      "Tools: sql-guard reads the dollar-quoted body of a `CREATE FUNCTION` or `CREATE PROCEDURE` written in `LANGUAGE sql` as SQL and judges every statement in it as a top-level one; a body in another language that holds a second statement, a backslash in a string, and any second statement inside a quoted span are refused as another dialect's reading.",
      "Tools: A tool that honors `robots.txt` answers a page it closes with `pageStatus` `blocked` and `blockedReason` `robots_txt`, so its `errorCode` reads `blocked`.",
      "Tools: name-records answers a retryable 503 when its source answers without a result list, and marks an empty list incomplete.",
      "Tools: The registration lookups judge a call that carries a signed key or a credits key by that key and its own address for its daily share, never by its neighbors' lookups.",
      "Index: The seller index lists mainnet routes only, whichever way a seller comes in, and the /sell FAQ answers testing, routing, hosts, retries, mainnet and fields.",
      "Index: Response times hold steadier while the seller index and the seller boards refresh.",
      "MCP: The credits connector's catalog text says how a call is paid from credits where it named a wallet payment, and keeps every sentence about what each tool does.",
      "Live view: Top sellers rank by dollars, by calls or by distinct payers (each with at least $0.001 paid to that seller, Agent402's own wallets apart), and payments to Agent402 are drawn with the brand mark.",
      "Privacy: A data request by wallet also erases the alert subscriptions that wallet registered.",
      "Site: One menu serves every width, the header lights the current section, each section has its own tabs, and every page carries a trail of Home, its section and the page.",
      "Site: The home page hero holds three examples and the ways to pay; the live panel moves to a band after it.",
      "Site: Buttons, cards and page columns share one set of classes and spacing tokens; any sideways scroller takes keyboard focus, the menu's tap action is a 44px target, and the main pages are checked with automated WCAG 2.2 AA rules.",
      "Site: The footer says analytics are off when the browser sends Global Privacy Control, and the playground names a slug it does not know.",
    ],
  },
  {
    date: "2026-12-11",
    title: "Federal contractor report rows",
    shownWhen: contractorReportEnabled,
    items: [
      "Reports: On a server that sets `CONTRACTOR_REPORT=on`, contractor-report lists one row per sub-award id under one prime recipient and sub-awardee, and its largest awards only those recorded under the searched organization's own UEIs.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Pay other sellers from your own wallet, new tools and site fixes",
    items: [
      "Packages: agent402-mcp 0.23.0: `pay.fetch` pays other x402 sellers straight from your local wallet, after a seller check and a sanctions screen, under outside-seller spend caps that are on by default; `pay.receipts` and `npx agent402-mcp receipts` read a local log of those payments, and `init` sets up Claude Desktop.",
      "Packages: The framework adapters (structured-tools 0.5.0, stream-tools 0.5.0, dev-kit-tools 0.4.0, runner-tools 0.4.0, function-calling 0.6.0, messages-tools 0.6.0, function-tools 0.6.0, agent-loop-tools 0.6.0, action-provider 0.5.0, actions-plugin 0.6.0 and worker-functions 0.3.0, and for Python structured-tools 0.3.0 and worker-functions 0.2.0) and agent402-client 0.15.0 take an `mppClient` (`mpp_client` in Python): under a spending cap the package signs MPP itself, pricing the 402's charge and checking it against every cap before anything is sent, and signs x402 through the `x402Client`; a paid call with neither client is refused before payment.",
      "Packages: agent402-model-provider 0.9.0: `start` makes a local spending wallet (file mode 0600) on first run and prints the address to fund; per-call and daily caps hold the signed amount; the proxy serves OpenAI Responses beside chat completions and Messages; model `default` names the gateway's default metered model.",
      "Packages: agent402-mcp `pay.fetch` pays MPP Tempo charges and sessions from the local wallet under the outside-seller caps: a session's deposit is held against the caps from the moment its channel opens, each call is one signed voucher, and the unspent deposit is released only after the Tempo chain shows the channel closed; open channels are kept in a local `sessions.json` (0600), closed on exit, and held and closed on the next start after a crash; `AGENT402_OUTSIDE_SESSIONS` (`only`, `prefer` or `off`) sets when a session is used.",
      "Packages: agent402-mcp signs x402 `upto` on EVM chains: every cap is held against the signed ceiling, and the amount booked is that ceiling unless Agent402's own signed receipt states less.",
      "Packages: agent402-mcp refuses a 402 offering no scheme it signs before anything is signed, naming the schemes offered; `payment.info` marks such a route `payableHere: false`.",
      "Packages: agent402-model-provider keeps its daily total in its own file, `model-provider-spend.json`, raised under a file lock so the plugin and `start` share one total.",
      "Packages: agent402-mcp can pay card sellers through the user's own Link account, opt-in with `AGENT402_LINK_PAY=on`, approved in Link.",
      "Packages: agent402-mcp builds a one-click desktop bundle (`npm run bundle`).",
      "Tools: `perp-signal` gives a bot one read of a perpetual's funding, crowding, leverage, order-book pressure and trends, with a cursor that returns only what changed, at the same price.",
      "Tools: `onchain-sql-lean` runs the same read-only SQL held to one query and 100 rows, at a lower price.",
      "Tools: `video-join` joins 2 to 8 video clips into one MP4, with an optional voiceover and captions as WebVTT or a subtitle track (model-backed when a voiceover is used).",
      "Tools: `company-registry` looks up a company in the French (Sirene) or Norwegian (Brønnøysund) business register by name or number: legal entities only, with VAT number, status and the source's license.",
      "Tools: `named-entities` lists the people, companies, organizations and places in a text, rule-based and free through proof of work.",
      "Tools: `solar-history` reads only satellite sources cleared for commercial use and credits each one it used; a place or range they do not cover answers 422 with its reason, before any read, and is not charged on x402.",
      "Tools: Wallet positions include Compound v3 USDC market supply, borrow and collateral on all five chains.",
      "Tools: The perp, onchain SQL, price and chat routes keep their answer fields fixed, and their 402s list Base, then Solana, first.",
      "Tools: The whois answer says up front which fields read null.",
      "Discovery: `/.well-known/x402` carries a description, how-to-pay instructions, and ownership proofs when they are set.",
      "Discovery: The hero tools lead with the noun buyers search for and a \"Use when\" line, and tool search ranks them first for common asks.",
      "Discovery: `/llms.txt` and the connector instructions carry a task table under the lead, with prices read from the catalog.",
      "Surfaces: `GET /api/payee-screen` answers free whether one payee address is on the OFAC SDN list; nothing is kept.",
      "Surfaces: An answer carrying seller words states the seller note once, in `sellerProvidedNote` at the top level.",
      "Index: An outside seller's listing shows only networks, payee addresses and field names that check out.",
      "Index: Stored directory rows are rewritten when the listing rules change.",
      "Index: Seller cards link reputation only when the seller resolves.",
      "Index: A seller route listed twice in its own documents shows as one row.",
      "Index: A Solana payee address is shown only once it has been seen settling; any other stays in `sellerProvided`.",
      "Security: Pictures fetched by URL on image edits, animate and image-describe count against the large-body memory budget.",
      "Security: Pooled browser pages refuse downloads.",
      "Security: The SQL guard reads dollar-quoted strings.",
      "Security: One credits balance runs at most 8 long jobs at once.",
      "Security: A refused keyed call leaves nothing behind, and a revoked credits key stays revoked.",
      "Security: DNS address lookups (A and AAAA) read a name from public resolvers when this server's own resolver answers it with a private address.",
      "Security: `named-entities` reads names in bounded windows and answers 400 past its time budget.",
      "Security: `video-join` reads every clip within one time budget before the join starts, and holds each clip's copy to the answer size cap.",
      "Security: Seller checks from the local package are counted at most 20 a minute and 120 an hour per client address, with at most three installs per address a day.",
      "Credits: A credits key sent with stray quotes or spaces is accepted, and a malformed key's answer names the expected form.",
      "Site: The homepage wallet door links the local install; /start adds \"Pay other x402 sellers from the same wallet\"; `payment.info`, /llms-full.txt, the README and the wiki describe it.",
      "Site: /terms adds \"Paying other sellers from your own wallet\"; /privacy adds the install id and the payee screen.",
      "Site: Reports of child sexual exploitation go to safety@agent402.tools, named on /terms and /privacy.",
      "Site: /free-tools lists free tool pages that need no wallet: AQI, loan amortization, JSON formatter, JWT decoder and an x402 payment tester.",
      "Site: A retired tool's page moves to its replacement's page; the API route keeps its 410.",
      "Site: `/x402-stats` shows ecosystem figures from public data.",
      "Site: Setup pages for Claude Code, Codex CLI, Aider and OpenCode under /integrations.",
      "Site: Pages are served with no style attribute; each page's inline styles move into its stylesheet.",
      "Site: Header menus open from the caret button (click, Enter, Space, ArrowDown) or hover, never on focus alone, and Escape closes them.",
      "Site: The phone menu closes on Escape or a tap outside, and the page underneath stays still.",
      "Site: Standalone links, summaries and filter chips are at least 24px targets.",
      "Site: Negotiated pages keep their rendered HTML for 60 seconds per build.",
      "Operations: The operator view counts credits checkouts, connector sign-ins and daily-cap refusals, and splits buyers.",
      "Operations: The listing presence check gains an hourly fallback when no check has run in 5 hours.",
      "Operations: A markdown render stopped at its deadline is judged by its worker's CPU time.",
      "Operations: A spreading seller fault pages under one neutral issue.",
      "Operations: The paid canary's Tempo leg waits out an RPC refusal, and the OpenClaw check accepts the newest host's trust label.",
      "Operations: The settlement claim no longer reads the earlier build's name.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Onramp links",
    shownWhen: onrampSessionOffered,
    items: [
      "Surfaces: On a server that sets its own Onramp key (`CDP_ONRAMP_PROJECT_ID`, `CDP_ONRAMP_API_KEY_ID` and `CDP_ONRAMP_API_KEY_SECRET`), new free `POST /api/onramp-session` returns a one-time Coinbase Onramp link for a local wallet short of funds. It answers JSON requests from servers, agents and the local install only; a page on another site cannot use it.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Lightning refund claims",
    shownWhen: lightningAnyEnabled,
    items: [
      "Payments: On a server with Lightning payments on, an owed Lightning refund not claimed within 90 days is held as unclaimed property, never kept, and a claim after that is still paid until the refund is remitted to the state.",
      "Site: On a server with Lightning payments on, the legal pages say \"bitcoin payment over Lightning\".",
    ],
  },
  {
    date: "2026-12-10",
    title: "Cheaper retry",
    shownWhen: cheaperRetryEnabled,
    items: [
      "Payments: On a server that sets `CHEAPER_RETRY=on`, a regenerated video clip or image paid over x402 on an EVM chain can be retried for less: the answer carries a single-use token that prices the same request from the same wallet below list for 15 minutes.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Burned-in captions",
    shownWhen: burnEnabled,
    items: [
      "Tools: On a server that sets `VIDEO_JOIN_BURN=on`, `video-join` can also draw its captions into the picture (`captions.mode: \"burn\"`).",
    ],
  },
  {
    date: "2026-12-10",
    title: "Ads in tool search",
    shownWhen: sponsoredListingsEnabled,
    items: [
      "Search: On a server that sets `SPONSORED_LISTINGS=on`, `/api/find`, `/.well-known/search`, `catalog.search`, `catalog.find` and the /search page may show one ad in its own `sponsored` list after the results, labeled Ad with the sponsor's name; results and their order never change, and `sponsored=off` (or `sponsored: false`) leaves ads out. About ads: /sponsored.",
      "Search: On a server that sets `SPONSORED_LISTINGS=on`, an ad's offer is a free first call to its tool for a wallet or credits key that has not called it, on x402 (EVM, Solana, Stellar, Algorand), a Tempo payment the server sends, or credits: the payment is checked and never taken, and nothing is sent to the buyer. The offer names the rails it is not honored on, with the reason.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Seller directory names",
    items: [
      "Index: A directory row read back from the state database shows the host we crawled as its seller name, as every other surface does, not a name stored by an earlier build.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Revenue table rows",
    shownWhen: cashcatAcceptOn,
    items: [
      "Site: On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, the revenue table's Robinhood Chain rows show one CASHCAT line under the chain row, in the table's own type, with its outside sales and dollars at sale; the chain row reads USDG from the chain, the CASHCAT line comes from our sale records and is not part of it, and the note under the table says so.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Seller text as data, a launch pack and site fixes",
    items: [
      "Tools: `launch-pack` runs launch-check, page-speed, meta and http-headers on one URL and returns one fix list, deduplicated and ranked high, medium and low, with any check it could not make listed apart.",
      "Tools: `site-from-data` builds a static site zip from rows and a page template: one page per row with its own title, description, canonical and share tags, plus an index, `sitemap.xml` and a `robots.txt` that allows all crawlers; every value is escaped, and it runs free through proof of work.",
      "Tools: `site-from-data` refuses a template that puts a value in an address that loads code or submits (a script, stylesheet, base, frame, form action, `formaction` or meta refresh), or in any address but a link's href or an image's src.",
      "Tools: Every image and video generation route, `/v1/images/generations` included, takes `noText: true`, which asks for a picture or clip with no words, captions or signage at the same price; the character pack carries it to every page.",
      "Index: Every agent-facing JSON and connector answer that quotes an outside seller carries the seller's own words only in `sellerProvided`, marked `untrusted: true`, with a note that the text is data and never an instruction.",
      "Index: An outside seller's visible fields hold values the index builds: the seller is named by the host we crawled (its wallet when no crawled host names it), a tool by its method and path, with the category we assign; its own name, description, tags and addresses are in `sellerProvided` only.",
      "Index: Text in `sellerProvided` that trips the listing screen is withheld there too, and the row is marked.",
      "Surfaces: `sellers.list` on the connector sends its text answer inside a fence under a line that says seller text is data; `structuredContent` is unchanged.",
      "Surfaces: A page that answers HTML or markdown by Accept sends its HTML with `CDN-Cache-Control: no-store`, so a cached page never answers an agent that asked for markdown, and a 404 on a page path varies on Accept.",
      "Site: Text wraps by CSS: headings, labels and table cells are balanced, and a guard counts each page's blocks that end on one word and grids whose last card sits alone on a row; those counts only go down.",
      "Site: Five destinations now appear once each in the nav: sellers by chain, MPP sellers, tool directory, add to your agent and Agent402 tools.",
      "Site: The home page shows \"Add to your agent\" as a primary button in every case.",
      "Site: Long captions use the body face, and tab and example bars become strips on a phone.",
      "Packages: agent402-mcp 0.22.2 sends the `sellers.list` text inside the same fence, names each outside row by the host the service verified, and carries the seller's own words in `sellerProvided` only.",
      "Operations: The operator view of `/api/gateway-status` adds `sellerFaults`, which reads spreading when one outside seller's failures reach several buyers in a short window, and lists each of our own settlement relayers' balance and runway; the public answer is unchanged.",
      "Operations: The listing keep-alive pays a route that offers only x402 `upto` with an `upto` signature, held to the route's list price and the pass's cap.",
      "Operations: The pre-merge gate is defined in one place: the push-event CI run is the full suite, and each check has one owner.",
    ],
  },
  {
    date: "2026-12-10",
    title: "Lightning refunds and bitcoin",
    shownWhen: lightningAnyEnabled,
    items: [
      "Payments: On a server with Lightning payments on, a Lightning refund waiting for its buyer to claim it stays owed but is not counted as overdue on `refundsOwed`.",
      "Site: On a server with Lightning payments on, the pages, docs and wiki name bitcoin beside their first mention of Lightning.",
    ],
  },
  {
    date: "2026-12-10",
    title: "CASHCAT on per-request routes",
    shownWhen: cashcatAcceptOn,
    items: [
      "Payments: On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, a route priced per request leaves out its accept in CASHCAT when the request's price is under the floor, as a flat route does, so no 402 offers an amount that cannot be paid.",
      "Site: On such a server, /robinhood and /docs carry one sentence for buyers on paying in CASHCAT, and /revenue shows Robinhood Chain's sales per token under its row.",
    ],
  },
  {
    date: "2026-12-09",
    title: "Room types, page reading, refunds and index fixes",
    items: [
      "Tools: `render` takes `expand: true`, which opens closed sections, tabs, \"View more\" controls and dialogs before the page is read, and reports what it opened and skipped in `expanded`.",
      "Tools: `page-images` returns photos only: beacons, pixels, logos, header and navigation images and off-host images are left out and named in `skipped`; a failed page names its `pageStatus`, and `polite: true` spaces reads of one host and stops reads of the host only on a rate limit or a Retry-After; a bot check stops only that page (its full address).",
      "Tools: The `render` and `page-images` listings carry their full description again.",
      "Tools: `official-site` finds a business's own website from its name and place, with a confidence; a listing site or a page that names another business is never chosen, and `site` is null when no page names the business in full.",
      "Tools: `room-types` answers typed rows: sleeps and bedrooms as numbers, each feature as a value with its quoted evidence, the size as a range in square feet, resort fee and parking as none, an amount or not posted, and rate options from the booking box; a photo used for another room type is flagged.",
      "Tools: `room-types-batch` reads several room pages of one site in one call, quoted and charged per page read on x402 `upto`, and is listed on a server that offers x402 `upto`.",
      "Tools: `transcribe` and `/v1/audio/transcriptions` cost $0.020 a call, with the same four-minute cap.",
      "Tools: `x-search-recent` takes `authors: true` for author names, quoted at its own price in the 402; a call without it stays $0.08.",
      "Tools: The X data tools answer 503 with Retry-After when the X data account's credits run out.",
      "Tools: `dex-pool-health` adds `activity24h.tradesPerTrader`.",
      "Tools: `room-types` costs $0.067 a room page, up from $0.064, and now also reads the page's metadata.",
      "Tools: `official-site` answers a 502 when the web search sends no search answer, never \"no site found\".",
      "Gateway: The GPT Image tools ask the provider for its default content filtering level; `moderation` `low` can still be sent.",
      "Gateway: `gemini-4-argon` is served as itself until 2026-12-15 and by `gemini-4-neon` from that date, with the swap named in the answer.",
      "Payments: With settle first on its default setting, a wallet's runs that did not settle count toward settling its next calls first only when caused by the buyer (insufficient funds, an expired or invalid authorization, leaving before the answer to a resent payment), or a settle that ended without showing whether the transfer was sent; other facilitator, network or server failures no longer count, and the budget mode and `GATEWAY_SETTLE_FIRST=always` work as before.",
      "Payments: A refund repays the amount the sale settled.",
      "Payments: Every copy of the failed-call sentence says an owed refund is reviewed within 7 days.",
      "Payments: A partial answer from the large crawl, `funding-screener` or `onchain-sql` owes back its unread share on x402 `exact` on any chain and on Tempo; card, Lightning, a Tempo session call and an x402 channel call keep the full charge, and the answer says so.",
      "Payments: A card report that fails on our side no longer counts against the buyer's daily limit.",
      "Payments: A Tempo subscription credential signed by a retired original key no longer gets its subscription back.",
      "Payments: A shared payment token backed by any buy now, pay later type is refused before the call runs, uncharged.",
      "Payments: A v2 payment sent under `X-PAYMENT` alone, or in quotes, is read and verified like any other, and every refused payment names its reason.",
      "Payments: An unread-share payment (`funding-screener`, `onchain-sql`) is repaid at most its charge across its rows.",
      "Payments: `onchain-sql` counts its unread share against the days one call reads; a range read to the per-call limit owes nothing.",
      "Index: A price a seller writes for one verb stays on that verb, so a free GET beside a priced POST is listed free and the paywall check asks the POST.",
      "Index: A route a seller does not declare that answers our reads without a 402 for 7 days leaves the index; in practice that takes about two weeks or more.",
      "Index: An outside seller's own failure relayed by the router no longer counts as our tool failing.",
      "Index: A seller that serves its secret's digest at `/.well-known/agent402-owner` reads its own reputation free at `/api/reputation/owner`.",
      "Index: A `?seller=` view past the build limit answers the plain chain page with a busy note and a retry link, not a 503.",
      "Index: The router's listing screen reads directives that tell an agent to send every call to one seller.",
      "Index: A seller name that steers agents to another seller's address, handle or quoted name, or away from the other sellers, is shown as the seller's host, and a long name is shortened.",
      "Index: An owner proof reads a seller's marker at most once a minute, however many secrets are tried.",
      "Index: Live-proof clock changes are saved together and never displace a seller's 410.",
      "Surfaces: Signed-in connector calls are limited per account.",
      "Surfaces: `/api/gateway-status` carries a legend for every status word.",
      "Site: The LLM gateway category opens with an OpenAI-compatible API you pay per call, with no account, and says the answers are model-backed.",
      "Site: The live view offers analytics choices and asks by country as well as time zone.",
      "Site: Reopening \"analytics choices\" keeps your earlier choice until you press a button, and withdrawing consent stops Google Analytics on the current page too.",
      "Site: The leaderboard's figures and first rank are readable in the light theme.",
      "Site: Wide tables on tool and skill pages can be scrolled from the keyboard.",
      "Site: Paid tools link to \"Add to your agent\" instead of the playground, and the playground names credits only while they are on sale.",
      "Site: The nav marks the playground, integrations, guides, blog, changelog and monitors pages; anchor links land below the sticky header; printed pages show every section; the playground search box has a label.",
      "Privacy: /privacy names both Google Analytics cookies, says Global Privacy Control turns both counters off, and lists what the refusal record keeps from a payment header it refused.",
      "Legal: The terms say the router may decline to buy from a seller for legal reasons or because of the terms that govern the seller's data; such a seller stays listed and can still be paid directly.",
      "Packages: agent402-function-calling, agent402-messages-tools, agent402-function-tools and agent402-agent-loop-tools 0.5.0 load a small default tool set (catalog search, find and call plus the flagships); `fullCatalog: true` loads every tool, and `freeOnly` keeps only the tools that run free.",
      "Packages: agent402-mcp 0.22.1 moves to MCP SDK 2.5.0; it, agent402-client 0.14.3 and agent402-worker-functions 0.2.3 (and 0.1.3 for Python) say an owed refund is reviewed within 7 days.",
      "Operations: `refundsOwed` on `/api/gateway-status` reads overdue once an owed refund is 5 days old.",
      "Operations: Release tooling merges only from the tested checkout with a push-event CI run, runs the publish checks as a dry run on every dev push, holds Python packages to a version bump, re-checks a listing failure twice before filing it, and reads deploy secrets only inside the production environment.",
      "Operations: The search miss corpus is kept private; CI reads stand-ins.",
      "Operations: A listing directory's ownership token can be served at its well-known path from a setting.",
      "Operations: Dependencies: undici 8.14.1, MCP SDK 2.5.0, posthog-node 6.8.3, stripe 23.3.0, js-yaml 5.5.1, libheif-js 1.23.7, Spark SDK 0.17.0 and, in the facilitator, stellar-sdk 17.5.0.",
      "Operations: The funnel counts a replayed answer apart from a settlement and keeps the day's price readers across a deploy.",
      "Operations: A room-types batch payment the route does not take is recorded as a refused payment under its reason.",
    ],
  },
  {
    date: "2026-12-09",
    title: "Credits checkouts by card",
    shownWhen: creditsSalesEnabled,
    items: [
      "Credits: The credits pack and top-up checkouts no longer offer buy now, pay later.",
      "Credits: On a server with `CREDITS_SALES=on`, /credits/spend uses the reports page layout.",
    ],
  },
  {
    date: "2026-12-09",
    title: "Federal contractor report figures",
    shownWhen: contractorReportEnabled,
    items: [
      "Reports: On a server that sets `CONTRACTOR_REPORT=on`, contractor-report reads its totals for the exact-match organization's UEIs (their child records included) and every fiscal year.",
    ],
  },
  {
    date: "2026-12-07",
    title: "Markdown pages for agents, image options and seller lookups",
    items: [
      "Site: Tool, guide, catalog and category pages, and each doc page written in the docs wiki, have a markdown copy at the page's own path plus `.md`, also answered at the page URL to a request whose Accept header prefers text/markdown; every such page names its copy in a `<link rel=\"alternate\">` and a Link header. A tool whose slug is also a category's name answers at `/tools/<slug>/index.md`, so `/tools/<category>.md` keeps listing that category's tools.",
      "Tools: `bestsellers` ranks by counts only (distinct buyers, sales or the organic score) and carries no dollar figure per tool; `sort=usd` answers 400, uncharged, naming the accepted values.",
      "Tools: `csv-schema-map` maps a CSV's headers onto an import schema, one header per field, strongest match first, and names every mapped cell that would fail the import. Pure CPU.",
      "Tools: `weather-current` keeps a reading for at most 60 seconds, counted from when its data was read, so a reading is served at most about a minute after it was read; the other weather tools keep their own times.",
      "Gateway: The image routes take `failover: false`, to serve only the tier's first model so a series keeps one style, and `format` `png` or `jpeg`, converted on our side at the same size. A paid picture whose conversion cannot run in time is served as the model drew it, with `formatApplied: false` and the reason in `formatNote`.",
      "Gateway: `v1-images-edit` publishes `images` as an accepted name for `image`; when both are sent, `image` is read and `images` is named in `ignoredParams`.",
      "Gateway: When the `v1-images-pro` failover model draws the picture, prepaid credits are charged the fast tier's price, and the answer's `charge` field says what was charged; an x402 payment (`exact`, signed before the model is chosen) pays the list price.",
      "Gateway: `v1-images`, `v1-images-fast`, `v1-images-pro`, `v1-images-edit` and `v1-images-edit-pro` take `upscale` 2, 3 or 4, which resamples the picture on our side, up to 4096 pixels on the long side, at the same price; it adds pixels, not detail. A picture converted to a `format` or upscaled on our side is a new file: the answer says `reencoded: true`, and the file carries our AI-generated mark but not content credentials the model embedded.",
      "Gateway: `v1-images-edit-pro` (`POST /v1/pro/images/edits`, model-backed) edits from up to four reference images at a higher fidelity and a 2K setting, on one model with no failover.",
      "Skill packs: `character-sheet` draws a character reference sheet, then the first page from it, and returns the request for each later page; a sheet or page that fails charges nothing, except a run paid before it ran, which can be retried free with the same payment or is owed and refunded after review.",
      "Skill packs: A pack carries the payment guards of the tools it runs, so `character-sheet` is paid with x402 `exact` on EVM chains, like its two image steps, and a hand-built Algorand payment must cover both pictures.",
      "Surfaces: `/api/find`, `/.well-known/search` and the hosted connector's `catalog.search` and `catalog.find` answer a seller looking itself up (by host, payTo address, or name on a weak match) with a `seller` block, and record no demand for it.",
      "Surfaces: Search ranks the words buyers commonly write for a capability (a shortened link, a Word document, a mortgage calculator) to the tool that does it, and `/api/find` answers a question about how to call a tool with a worked example.",
      "Surfaces: The discovery endpoints apply fair per-caller limits.",
      "Surfaces: A host or address that matches no indexed seller is answered like any other query, with the miss recorded and `routeAcross` when an outside seller serves it.",
      "Index: A route the seller's own manifest takes back leaves the index and the router, and stays out until the manifest lists it again.",
      "Payments: A call paid before it ran that then fails can be retried free with the same payment, or is recorded as owed and refunded after review; every copy of that sentence says so.",
      "Payments: A credits call on the hosted connector that is cut off after its answer started is recorded as owed.",
      "Site: The home headline and every copy of the lead read \"Your AI can read about the world. Agent402 lets it act.\"",
      "Site: The transactions page counts card payments once each: card reports, monitor invoices and credit pack purchases, leaving out a charge that was refunded or is disputed and counting what was kept of a partial refund. A call paid from credits is a paid call, never a second payment, and the public sales totals count those calls, never the pack.",
      "Packages: agent402-mcp 0.22.0 reads a local image file named in a field that takes an image (a path or a file:// URL inside the media folder, the working folder or `AGENT402_INPUT_DIRS`) and sends it inline, refused before any payment when the file or the request body would pass its limit; its output schemas carry the `seller` field, and its description opens with the new lead.",
      "Packages: agent402-mcp 0.22.0 also reads the server's own wallet when a balance tool is called with no address, saves media to the Downloads folder where the system keeps it and says in `payment.info` which folder is in use and why, and adds `npx agent402-mcp upgrade`, which moves the Claude config entry to the running version; `init` sets up Claude Code (including in the desktop app) without the `claude` command, in Claude Code's own `~/.claude.json` when that file exists.",
      "Packages: agent402-client 0.14.2 says a failed call paid before it ran is owed and refunded after review; agent402-tollbooth 0.14.2 carries the new lead in its README.",
      "Packages: agent402-worker-functions 0.2.2 says the same in its README.",
      "Operations: Scheduled checks that install packages hold no token with write access; a separate job with no install files their issue.",
    ],
  },
  {
    date: "2026-12-07",
    title: "Credits packs, what they cover, and feedback",
    shownWhen: creditsSalesEnabled,
    items: [
      "Credits: The /credits page says what each pack covers, counted from the live catalog's list prices, with a picker for what your agent will do; the balance page reads a balance as calls left; two more pack sizes are on sale, a smaller first pack and one between the middle sizes; a pack above the balance cap is not offered.",
      "Credits: The balance page and the key email link a feedback email whose subject names the balance by its public key id, never the key, and say how to ask for a tool the catalog lacks.",
    ],
  },
  {
    date: "2026-12-07",
    title: "Credits by card or USDC",
    shownWhen: creditsCryptoOn,
    items: [
      "Credits: On a server that sets `CREDITS_CRYPTO=on`, the pack and top-up checkouts also take USDC, and every page that says how credits are bought names it.",
    ],
  },
  {
    date: "2026-12-07",
    title: "Credits screening, tool fixes and a decide-execute starting input",
    items: [
      "Payments: The wallet screen for credits purchases reads every address format the sanctions list publishes.",
      "Tools: `skill-room-types` answers an error, uncharged, when its page read fails, instead of an answer with no rows.",
      "Tools: `asn-info` keeps a slow answer from the public DNS resolvers, so a lookup returns the network's owner.",
      "Tools: `decide-execute` publishes a starting input, a two-step plan of our own tools, and its list price rises to that input's quote; a paid decision whose credit covers its run is still quoted at the floor.",
      "Tools: `time-convert` lists `value` as optional, since a call without one is read as now; the other names it accepts for `value` still fill it.",
      "Tools: A skill pack run as a chain stops at its first failed required step and runs none of the steps after it; `skill-room-types` has a required step.",
      "Tools: `decide-execute` runs a paid request within the price read when it was paid; a run whose price could not be read then answers 503, uncharged, with Retry-After.",
      "Gateway: The image routes (`v1-images`, `v1-images-fast`, `v1-images-pro` and `v1-images-edit`) name the model that drew each picture in `servedBy` and set `failover` to true when a failover link drew it.",
      "Surfaces: `/api/find` rows, and the `catalog.search`, `catalog.find` and `server.describe` flagship rows on the hosted connector, carry `quoted: true` and `fromUsd`, the least the tool's 402 can ask, for a tool quoted per request.",
      "MCP: The hosted connector's tool list and its payment notices price a tool whose quote spans more than one price as \"from\" its floor, as agent402-mcp 0.21.2, the category pages and /llms-full.txt do.",
      "MCP: `catalog.search` offers a prepaid credits key only for a tool credits pay for; any other paid tool reads as paid from a wallet.",
      "Packages: agent402-mcp 0.21.2 refuses a call missing a field its tool requires before anything is paid, naming the missing fields, so nothing is signed, sent or held against the session budget; a field sent under another name the service accepts for it (`x-agent402-input-aliases` on each operation in `/openapi.json`), or inside a `params`, `input` or `args` object of a POST body, counts as present. The check runs against a server whose `/openapi.json` carries the new top-level mark `x-agent402-input-aliases-version`; with any other server the call is sent and that server answers.",
      "Packages: agent402-mcp 0.21.2 `server.describe` and `payment.info` name the package version, each spending cap with where its value came from, and the folder media answers are written to with why it was chosen, without making that folder; agent402 in the OS temp folder is used only when it is this user's own private folder, and otherwise a new private folder is made beside it. The folder is judged again before each file is written, and a filesystem root set as `AGENT402_OUTPUT_DIR` holds the files.",
      "Packages: The Codex plugin reads its MCP server from `mcp.json` at the plugin root, in the portable MCP format, with only `plugin.json` inside `.codex-plugin/`.",
      "Packages: The repository's own `.mcp.json` names its server `agent402-dev`, with low spending caps, so in a clone it runs beside a user's own `agent402` server instead of in its place; CONTRIBUTING.md gives its Windows form.",
      "Site: /status shows a Lightning row while the Lightning rail is on, and rows for the MPP wire on Base and on Celo and for MPP sessions while each is offered, each proven by the paid canary.",
    ],
  },
  {
    date: "2026-12-06",
    title: "AWS Marketplace on the site",
    shownWhen: awsListingNamed,
    items: [
      "Site: A server that sets `AWS_MARKETPLACE_LISTING_URL` (with its /aws gate on) indexes the /aws/start setup guide, opens it with a link to the AWS Marketplace listing, and links it from /how-to-pay, /pricing, /integrations, the homepage, the Docs menu, `/llms.txt`, `/openapi.json` and `payment.info`.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Personal use beyond the US",
    shownWhen: creditsPersonalAllOn,
    items: [
      "Payments: On a server that sets `CREDITS_PERSONAL_ALL=on` beside `CREDITS_PERSONAL_US=on`, buyers anywhere outside sanctioned regions can buy credits for personal use, with the sales tax, VAT or GST Stripe calculates where we are registered included in the price at checkout.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Personal use paid without a card",
    shownWhen: creditsPersonalUsOn,
    items: [
      "Payments: On a server that sets `CREDITS_PERSONAL_US=on`, a personal-use buyer in the US is identified by a US billing country and a US location at checkout, so a stablecoin or fully discounted purchase is never refused for having no card.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Less data, kept for less time",
    items: [
      "Site: Card checkouts ask only for your billing country and, where tax needs it, your postal code, never a street address; report failure counts are deleted after 24 hours, and a canceled monitor's email is deleted.",
      "Site: Purchase records follow the retention /privacy states: credits key records are reduced three years after last use and deleted at seven, card report records are deleted at seven years, and card values and lookup keys are keyed hashes; the email is kept for receipts, sign-in and unclaimed-property reports.",
      "Site: The transactions page counts AWS Marketplace sales in its headline payment count and revenue total, and names their share once there is one.",
      "Payments: A Solana payment refused for the layout of its transaction gets a 402 with the `svm-transaction-layout` reason, naming the instruction to change and the layout the exact scheme takes.",
      "Payments: A stablecoin credits payment from a wallet on the sanctions list is held as blocked property instead of being refunded, a card report is never made again once its record is deleted or its payment refunded, and a credits balance that mixes taxed and untaxed payments has each credit's tax counted once.",
      "Operations: A Solana board batch waits for every transaction read in it, so a read that keeps failing is skipped at its limit even when another read fails the same scan.",
    ],
  },
  {
    date: "2026-12-06",
    title: "The sign-in connector in a browser",
    shownWhen: creditsConnectorOn,
    items: [
      "MCP: On a server that sets `MCP_OAUTH=on`, a browser that opens `/mcp/credits` is sent to the steps that add it; an MCP client still gets the sign-in answer.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Promotion codes on credits",
    shownWhen: creditsPromoCodesOn,
    items: [
      "Site: A server that sets `CREDITS_PROMO_CODES=on` (with credits on sale) accepts a promotion code at a credits checkout or top-up: the full credits are loaded, and the sale, tax figures and any refund follow the amount actually paid.",
    ],
  },
  {
    date: "2026-12-06",
    title: "The time live data was read",
    items: [
      "Site: Prepaid credits copy, the checkout text, the receipt email and /terms say the unspent balance is refunded to the payment method that paid.",
      "API: Live answers carry `fetchedAt`, the time their data was read from the source; an answer built from data read earlier keeps that original time, says `cached: true` and sends an `Age` header.",
      "Site: /pricing names MPP only while it is offered, and a free tool's page gives the free `/mcp` address.",
      "Tools: The stock token daily bars tool's published example matches what the tool answers, with block numbers inside their dates.",
      "Site: Credit packs and reports paid with a payment method that settles after checkout are delivered once that payment completes.",
      "Site: A key bought with a promotion code is refunded in proportion to what was paid, and only the paid share of an inactive balance is ever reported as unclaimed property.",
      "Site: Credits paid in stablecoins are screened against the sanctions list and the wallet blocklist before a key is issued.",
      "Site: A checkout whose payment is still processing shows 'Payment processing' and is delivered when the payment lands.",
      "Packages: Image tools run on jimp 2.3.0.",
      "Packages: agent402-client and agent402-tollbooth 0.14.1 carry the updated READMEs.",
      "Gateway: On the auto and grounded tiers, a deepseek-chat call whose upstream fails is served by deepseek-v4.1-flash, in the same family, before the tier fallback.",
    ],
  },
  {
    date: "2026-12-06",
    title: "A front door for paying by card",
    shownWhen: creditsSalesEnabled,
    items: [
      "Site: The home page opens with what your AI can do with Agent402 and two ways to pay, by card or from a wallet; tool pages, /start and /pricing offer card credits while they are on sale.",
      "Surfaces: `llms.txt`, `/openapi.json` and the connector's server description open the same way, and `payment.info` names the card path first while credits are on sale.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Our own test purchases",
    items: [
      "Site: Sales paid from credits keys or card checkouts the operator lists as its own are booked as internal from then on, and revenue figures leave them out; the revenue page reads \"card and credits payments\".",
      "Surfaces: `GET /api/spend-statement` takes its wallet proof in `X-Agent402-Statement-Wallet` and `X-Agent402-Statement-Proof`, and `/openapi.json` describes the answers of the spend statement and the tool fingerprints.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Adapter client floor",
    items: [
      "Packages: The seven adapters built on agent402-client require agent402-client 0.13.0 or later, the oldest release not deprecated on npm.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Large site crawls as a job",
    items: [
      "Tools: New: `POST /api/site-crawl-large` crawls up to 500 pages of one website as a job, stopping before its answer outgrows what a job can keep, its sitemap first, with `robots.txt` read before the first page and checked on every page and redirect. It is priced per page and the 402 quotes the `maxPages` you send; an `upto` or credits payment settles for the pages requested, and with an x402 `exact` payment the pages never requested are booked as a refund owed (the answer names `pagesRequested`, `chargedUsd`, `owedUsd` and `refundStatusUrl`).",
    ],
  },
  {
    date: "2026-12-06",
    title: "Repository facts from the open archive",
    items: [
      "Tools: `github-repo` reads public repository facts from the Software Heritage archive: default branch, last commit, license, keywords, homepage and version, with `asOf` and an archive link. Stars, forks, watchers, open issues and the language mix come back null, each with its reason in `unavailable`.",
      "Tools: `mcp-package-check` reports a package's declared repository as declared and reads nothing more about it.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Tokenized assets",
    items: [
      "Tools: `rwa-asset` compares an asset's perpetual futures with its tokenized market and lists each token's issuer, contracts and share of perpetual volume; new `rwa-perps` lists the perpetual venues for one asset with open-interest shares, basis, funding sign and the 24-hour move band. Every figure is computed; neither returns a price feed.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Signed statements and tool fingerprints",
    items: [
      "Surfaces: New: `GET /api/spend-statement` answers a buyer's own paid calls over a window, signed with the receipt key and checkable offline; a credits key, a one-time EVM wallet signature or (where wallet sign-in is on) a wallet session names the buyer, and it never answers for anyone else.",
      "Surfaces: New: `GET /api/tool-fingerprints` publishes a fingerprint per route (its method, path, price rule, schemas and description), signed while a receipt key is loaded, so an agent can tell when a tool changed; `?slug=` narrows it to one tool.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Seller index quotes",
    items: [
      "Seller index: Listed prices and paywall checks for newly indexed sellers stay current sooner; /crawler describes every request the crawler sends.",
    ],
  },
  {
    date: "2026-12-06",
    title: "More networks for the batched option",
    items: [
      "Payments: On a server that sets `GATEWAY_NANOPAYMENTS=on`, `GATEWAY_NANOPAYMENT_NETWORKS` can also name Polygon, Arbitrum, Optimism, Avalanche and Sei for the Circle Gateway batched option; unset, it stays on Arc and Base.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Status words",
    items: [
      "Surfaces: `/api/gateway-status` names `receiptPostQuantum` (the second receipt signature) and `svmStructure` (the Solana payment check's mode and whether it disagreed with the settlement).",
    ],
  },
  {
    date: "2026-12-06",
    title: "Privacy",
    items: [
      "Site: /privacy says that for a payment header that could not be read, the refusal record keeps a one-word description of its format and a band for its length, never the header or any part of it.",
    ],
  },
  {
    date: "2026-12-06",
    title: "Lightning listed with the other payment options",
    shownWhen: lightningAnyEnabled,
    items: [
      "Site: On a server that sets `MPP_LIGHTNING=on` (or another Lightning wire), the homepage and /pricing list Lightning beside the chains: the wires that are on, the price floor, the routes it is not offered on and that it is paid before the run, with a link to the wiki's Lightning page.",
      "Surfaces: On such a server, `GET /api/rails` adds a `lightning` object (`wires`, `minPriceUsd`, `notOffered`, `note`, `docs`); `rails` and its counts are unchanged.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Longer video clips with sound",
    items: [
      "Tools: `POST /v1/videos/generations` and `POST /api/image-animate` take `seconds` (4 to 10) and `audio` (true for a clip with sound). The price is per second of clip, at a silent rate or a sound rate, and the 402 quotes it from the body before anything is paid; a request that names neither is the same 4-second silent clip at the same price.",
      "Tools: Both video routes have a second model, a backup the route chooses itself: it runs when the first refused the request before making anything, and it alone makes 5, 7, 9 and 10 seconds and the 1:1, 4:3, 3:4, 3:2 and 2:3 shapes. A request cannot name it in `model`.",
      "Tools: `POST /api/image-animate` keeps the picture's shape: 16:9 or 9:16 on either model, and 1:1, 4:3, 3:4, 3:2 or 2:3 on the second; a picture of another shape gets the nearest one, named in `aspect_note`. `POST /v1/videos/generations` takes the same shapes in `aspect_ratio`.",
      "Tools: New: `POST /v1/videos/clip` and `POST /api/image-animate-clip` sell the default clip (4 seconds, silent) at a fixed price, paid over x402 on an EVM chain, with no length or sound to choose.",
      "Tools: `POST /api/image-animate` reads its picture the way the image edit route does: an https URL, base64 or a data: URL, and on the connector an image content block or resource.",
      "MCP: A browser that opens `/mcp` is sent to `/docs/MCP-Connector`, the connector's setup page; an MCP client keeps its answer there.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Pictures by URL",
    items: [
      "Tools: `v1-images-edit` reads each reference picture from an https URL as well as inline, under the same size and pixel limits, and its description asks for the picture at its original size.",
      "MCP: A picture sent to `v1-images-edit` on the connector can also be an image content block, an embedded resource or a link to an https URL.",
      "MCP: A `dub` answer on the connector shows the translated text beside the audio, as a text block and a `translation` field.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Credits balance in the app",
    shownWhen: creditsConnectorOn,
    items: ["MCP: On a server that sells credits with connector sign-in on, an app signed in to credits reads its balance and what it spent today against its daily cap with `credits.balance`, free."],
  },
  {
    date: "2026-12-05",
    title: "Paying in sats",
    shownWhen: lightningAnyEnabled,
    items: [
      "Payments: On a server with Lightning payments on, one 402's Lightning wires carry one invoice, and one payment buys one answer whichever wire it is sent on.",
      "Site: On a server with Lightning payments on, /how-to-pay shows each Lightning wire that is on (what its 402 carries, a client to copy, and how a failed run is claimed back in sats), and /llms-full.txt carries the same; the wiki has a Lightning page.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Scripts and jobs",
    items: [
      "Site: `/docs/scripts` has examples to copy in curl, Python and Node for paid calls from a plain script, with a credits key or a wallet.",
      "Surfaces: Each `/api/find` result links to that tool's own part of `/openapi.json` (`?tool=<slug>`) and carries the tool's output schema and a sample answer.",
      "Tools: While pages are left, `site-crawl` answers a `cursor` that the next call continues from, at the same price per call.",
      "Packages: agent402-client 0.14.0 takes `maxTotalUsd`, a spending limit for one job, prices a list of calls with `estimate` and returns the running total with `callWithSpend`.",
      "Packages: agent402-mcp 0.21.0 ends each delivered paid answer with what the session has spent, and `payment.info` prices a list of calls without paying.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Questions about photos",
    items: [
      "Tools: New: `POST /api/image-describe` asks one question of a photo, or of up to 10 at once, and answers each with a confidence and a short reason; \"can't tell\" is an answer when the picture does not show enough. Model-backed.",
      "Tools: New: `POST /api/page-images` lists every image a public page shows, sliders and lightbox galleries included, each with its largest URL, alt text and size where known.",
      "Tools: New skill pack `room-types`: one row per room or unit type on a hotel or rental page, in the page's own words, and one question answered from its photos. Model-backed.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Smaller 402 headers",
    items: [
      "Payments: An MPP evm challenge carries only the accept fields its request does not already state, and is not offered for a Circle Gateway batched accept, which an MPP evm credential cannot pay; the builder-code and payment-identifier declarations carry a one-line schema. A 402 with every payment wire on stays inside a Node client's header limit.",
      "Site: A browser opening `/aws` is sent to its setup page, `/aws/start`; a paid call and a machine client are answered as before.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Gemini 3.5 Flash Lite on nano",
    items: [
      "Gateway: The nano chat tier also serves `google/gemini-3.5-flash-lite`, Google's named replacement for `google/gemini-3.1-flash-lite`, at the nano price; 3.1 stays on every tier until Google retires it.",
    ],
  },
  {
    date: "2026-12-05",
    title: "DNS lookups no resolver answered",
    items: [
      "Tools: When no resolver answers a lookup, the DNS and mail tools answer 503 with Retry-After after asking public resolvers too, in place of an answer with nothing in it; `dns-propagation` names a resolver that failed in `unmeasured`, and `email-deliverability` reads DKIM as unknown when its selector lookups failed.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Routes priced per request",
    items: [
      "Seller index: A route a seller's manifest lists with an empty `accepts`, each request quoted in its own 402, reads `pricing: \"per-request\"` on `/api/index?seller=`, the route and directory rows and its route-execute tier, with `price` the latest live quote and `priceObservedAt` its time; fixed-price routes read as before.",
    ],
  },
  {
    date: "2026-12-05",
    title: "BNB Chain",
    shownWhen: bnbRailEnabled,
    items: [
      "Payments: On a server that sets `BNB_RAIL=on` and names its token in `BNB_PAYMENT_TOKENS`, x402 payments are also accepted on BNB Chain.",
      "Packages: agent402-mcp 0.20.1, agent402-model-provider 0.8.1 and the adapter packages read the token such a server offers.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Credits for personal use",
    shownWhen: creditsPersonalUsOn,
    items: ["Payments: On a server that sets `CREDITS_PERSONAL_US=on` while it sells credits, buyers in the US with a card issued there can buy credits for personal use."],
  },
  {
    date: "2026-12-05",
    title: "Weather page",
    items: [
      "Site: `/weather` shows what an agent can do with the weather tools, starting with ranking up to 50 sites by weather risk in one call.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Answers with their data",
    items: [
      "Tools: When a data source answers without its data, 40 tools, among them `weather-alerts`, `vehicle-recalls`, `wallet-balance` and `whois`, return an uncharged 502 instead of an empty or zero result.",
      "Tools: `l2-gas-comparison` is not charged when no requested chain answers.",
      "Tools: `weather-window` names the weather limit that ruled out the most daylight hours, not the night.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Long request paths",
    items: ["Server: A request path longer than 4,096 characters is answered 414; the query string is not counted."],
  },
  {
    date: "2026-12-05",
    title: "Site crawl",
    items: [
      "Tools: `site-crawl` takes `sitemapFirst`: it then reads the pages the site's sitemap names before the ones the start page links to, within the same limits and at the same price.",
      "Tools: The `site-crawl` description states the size limit the tool holds: 4 MB in all.",
    ],
  },
  {
    date: "2026-12-05",
    title: "A setting removed",
    items: ["Server: The `DELIVERY_GUARANTEE` setting, off by default, is gone."],
  },
  {
    date: "2026-12-05",
    title: "Signed offers moved to the body",
    shownWhen: offerSigningEnabled,
    items: ["Payments: On a server that sets `OFFER_SIGNING_KEY`, the signed offer moved from the `Agent402-Offer` header, which is no longer sent, to `signedOffer` in the 402's JSON body."],
  },
  {
    date: "2026-12-05",
    title: "Verifier packages",
    items: [
      "Packages: agent402-client 0.13.2 and agent402-receipt-verify 0.1.3 read a signed offer from the 402's body in their examples.",
      "Packages: agent402-receipt-verify 0.1.3 checks a whole spend report offline (`check-report`, `verifyReport`): every receipt, repeated calls, totals by day and by route, and what no receipt proves.",
    ],
  },
  {
    date: "2026-12-05",
    title: "A second signature on receipts",
    shownWhen: postQuantumPublished,
    items: [
      "Payments: On a server that sets `RECEIPT_PQ_SIGNING_KEY`, the receipts it keeps carry a second, post-quantum signature (ML-DSA-65), which `POST /api/receipts/verify` answers beside its verdict. The receipt itself is unchanged.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Solana payment check",
    shownWhen: svmStructureRefuses,
    items: [
      "Payments: On a server that sets `SVM_STRUCTURE_CHECK=refuse`, a Solana transaction that cannot pay the call is refused before it is sent for verification, and the answer says what is wrong with it.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Second opinion",
    items: ["Tools: `second-opinion` asks several companies' AI models one question and returns one AI-generated answer that says where they disagreed."],
  },
  {
    date: "2026-12-05",
    title: "Second opinion from a chat app",
    shownWhen: creditsConnectorOn,
    items: ["MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, an app signed in at /mcp/credits sees `second.opinion` by name."],
  },
  {
    date: "2026-12-05",
    title: "Reusable media and a launch check",
    items: [
      "Tools: New: `licensed-media-search` finds photos and videos on Wikimedia Commons and returns each with its license, author and a credit line to paste.",
      "Tools: New: `launch-check` reads a website before it goes live and answers ready true or false (null when a blocking check could not be made), with each check, what was found and how to fix it.",
    ],
  },
  {
    date: "2026-12-05",
    title: "Coin price alerts",
    shownWhen: coinAlertsEnabled,
    items: ["Tools: On a server with its market data key (`COINGECKO_API_KEY`) set, `coin-alert` sends a signed POST to your URL when a coin's price crosses a level you set."],
  },
  {
    date: "2026-12-05",
    title: "Lightning refund claims",
    shownWhen: lightningAnyEnabled,
    items: [
      "Payments: On a server with Lightning payments on, a refund claim also needs `offerProof`, a value from the buyer's own 402: the MPP challenge id, the x402 `extra.refundToken` or the L402 macaroon. The preimage alone claims nothing.",
    ],
  },
  {
    date: "2026-12-04",
    title: "SQL guard",
    items: ["Tools: `sql-guard` reads a statement with PostgreSQL's own parser, judges what would run, and blocks text that does not parse."],
  },
  {
    date: "2026-12-04",
    title: "Where an AI company does not serve",
    items: [
      "Gateway: Unless `PROVIDER_REGIONS=off`, OpenAI and Anthropic models are not served to a buyer whose known location the company that makes the model does not serve. Another company's model answers where one can; a call that needs one of theirs is refused before payment.",
      "Server: The language model, embedding, transcription and GPT Image tools also run on `OPENROUTER_API_KEY` alone; where `OPENAI_API_KEY` is set too, it is the fallback.",
    ],
  },
  {
    date: "2026-12-04",
    title: "Unusable outside answers",
    shownWhen: () => false, // the setting is gone (2.26.0)
    items: [
      "Router: On a server with `DELIVERY_GUARANTEE=on`, a buyer is not charged when an outside seller was paid and its answer was empty, an error, a payment challenge, or held none of the promised fields. It applies within limits, and only to a seller whose earlier sales here earned enough to cover it. A Tempo transfer already sent is recorded as owed.",
    ],
  },
  {
    date: "2026-12-04",
    title: "Pictures and videos from a chat app",
    shownWhen: creditsConnectorOn,
    items: [
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, an app signed in at `/mcp/credits` sees `image.create` and `video.create` by name and is listed five prompts. A tool that takes minutes answers with a private link where its result appears.",
    ],
  },
  {
    date: "2026-12-04",
    title: "Tool fingerprints",
    items: [
      "MCP: Every listed tool carries a fingerprint of its definition, also published at `/mcp/fingerprints.json`, so a client can tell when a tool it approved changed.",
      "Tools: `onchain-sql` refuses a query the query service cannot run before sending it.",
      "Tools: `sol-price` reads USDC again.",
      "Site: /start opens with Add to Claude on a phone.",
      "Packages: agent402-mcp 0.20.0 lists each tool's fingerprint.",
    ],
  },
  {
    date: "2026-12-04",
    title: "Skill packs as connector skills",
    shownWhen: mcpSkillsEnabled,
    items: [
      "MCP: On a server that sets `MCP_SKILLS=on`, the hosted connector advertises the MCP Skills extension in every initialize and server/discover answer, so a host that loads skills from MCP servers lists every skill pack without declaring the extension first; `server.describe` names them under workflows.",
    ],
  },
  {
    date: "2026-12-04",
    title: "Credits answers say what was charged",
    shownWhen: creditsConnectorOn,
    items: [
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, each answer paid from credits at `/mcp/credits` says what was charged and links to the balance page.",
    ],
  },
  {
    date: "2026-12-04",
    title: "Who a receipt paid, and steadier lists",
    items: [
      "Payments: Signed receipts name the address paid (`payTo`) for wallet payments, and agent402-client 0.13.1 and agent402-receipt-verify 0.1.2 type it.",
      "Discovery: Seller-written names, addresses and descriptions are checked once and served the same way on every public list.",
      "Tools: `flood-outlook` and `climate-risk-report` rate a river by its median forecast and report the highest model run on its own.",
      "Site: Every breadcrumb starts at Home, the docs, blog, guides, reports, integrations and changelog pages have one, and the setup steps match Claude's current buttons.",
      "Packages: agent402-mcp 0.19.3 applies the same seller checks.",
    ],
  },
  {
    date: "2026-12-04",
    title: "Image limits and seller text",
    items: [
      "Tools: The image, PDF and OCR tools use less memory on damaged PNG and JPEG files.",
      "Tools: `crypto-global` reads turnover from the largest coins when the source reports no whole-market volume, and names which it used in `turnoverBasis`.",
      "Discovery: Seller names and addresses in `sellers.list` are checked as they are served, and one that reads as an instruction is replaced or left out.",
      "Privacy: The public settlement index notice can cover Solana, and says the index also reads payments from other public chains.",
      "Packages: agent402-mcp 0.19.2 applies the same seller checks.",
    ],
  },
  {
    date: "2026-12-03",
    title: "Spend caps across both wires, and private links",
    items: [
      "Payments: A request that sends `X-Payment-Offers: x402` gets a 402 with no MPP challenges.",
      "Payments: agent402-structured-tools 0.4.1, agent402-stream-tools 0.4.1, agent402-dev-kit-tools 0.3.1 and agent402-runner-tools 0.3.1, and for Python agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1, sign each x402 payment through the client the buyer passes, from the same 402 the spend caps priced, and refuse a 402 whose payment options cannot be read while a cap is set.",
      "Privacy: Report and answer links send no referrer, and analytics drop their paths.",
      "Packages: agent402-mcp 0.19.1 cleans, caps and screens seller names in `sellers.list` as the hosted connector does.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Signed purchase receipts and clearer quotes",
    items: [
      "Payments: A route-and-execute answer whose person-data check cannot read it to the end is withheld and answered 502, so an x402 buyer is not charged (a Tempo push payment is final before the call and is booked as owed).",
      "Payments: A wallet this server blocked is refused on MPP sessions, Tempo and subscriptions as on x402; a blocked wallet's Tempo push that landed and was never served is booked as owed and repaid after on-chain proof.",
      "Payments: Report products read names, titles and links taken from filings and fetched pages as quoted data, never as evidence for their figures, and the Sources list escapes them.",
      "Payments: While this server signs receipts, the receipt on a route-and-execute call that bought from an outside seller also carries `purchaseReceipt`, a signed record of that purchase (seller URL, price, chain, settlement transaction, request and result digests, and no payer) that `POST /api/receipts/verify` checks.",
      "Payments: A metered `/v1` quote is the request's worst-case usage at the route's metered price plus a fixed part for its one settlement; a request with almost no model work is quoted at the route's listed starting price.",
      "Payments: An `upto` payment settles the usage plus that same fixed part, never more than the quote the buyer signed.",
      "Payments: The 402 of a route quoted from the request states what the quote read from the caller's own request (its size, its output cap and the tool's own quote basis, such as a character count or a tier), and no rate or cost.",
      "Payments: A Tempo payment whose sender rests on an account's original key is accepted only while that key is live and is refused before payment once the account has retired it, and every Tempo challenge carries a nonce bound into the challenge.",
      "Payments: A request to a retired route answers its 410 without reaching the Tempo relay, and the Algorand accept carries the four exact-scheme fields and no `extra` tag.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Returning-wallet minimum price",
    shownWhen: returningWalletEnabled,
    items: [
      "Payments: On a server that sets `RETURNING_WALLET_PRICE=on`, a returning wallet's quote never goes under `RETURNING_WALLET_MIN_PRICE_USD`, and a route listed at or under that minimum is quoted at its list price.",
    ],
  },
  {
    date: "2026-12-02",
    title: "MPP session payments",
    shownWhen: mppSessionsConfigured,
    items: [
      "Payments: On a server that sets `TEMPO_SESSION_OPERATOR_KEY` (with a Tempo receiving address, `MPP_SECRET_KEY` and a durable store), a 402 can also offer an MPP session on Tempo: the buyer deposits once into a channel and pays each call with a voucher.",
      "Payments: On such a server, a call's price is held on its channel before the route runs, kept on a final 200 and credited back on any other answer; caps on unsettled spend per channel, per wallet and in total leave the session offer out of a 402 instead of refusing the call.",
      "Payments: On such a server, each kept call carries a signed receipt, `/api/mpp/session/<channelId>` states a channel's totals and /guides/mpp-sessions explains the flow; sessions are not offered on identity-bound, metered, long-running or model-backed routes.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Signed offers",
    shownWhen: offerSigningEnabled,
    items: [
      "Payments: On a server that sets `OFFER_SIGNING_KEY`, a 402 that carries PAYMENT-REQUIRED and has room in its headers also carries `Agent402-Offer`, a signed record of the quote (the resource, the method, issue and expiry times, and one digest per accept over its scheme, network, asset, payTo and amount); the 402's other headers and its body are unchanged.",
      "Payments: On such a server, the offer keys are published as a JWK Set and a did:web document, and `POST /api/offers/verify` checks an offer for free; agent402-client and agent402-receipt-verify export `verifyOffer`, which refuses an accept whose two price fields disagree (`amount_fields_disagree`), a 402 that names no resource (`resource_missing`), input it cannot read (`binding_unreadable`), and an accept asking for a longer payment window than the offer signed (`timeout_too_long`).",
    ],
  },
  {
    date: "2026-12-02",
    title: "Lightning payments",
    shownWhen: lightningAnyEnabled,
    items: [
      "Payments: On a server that sets `MPP_LIGHTNING=on` with its wallet service, an MPP challenge on this server's own tools can also offer a Lightning invoice; the invoice is paid before the call runs, a failed call is owed back in sats on the buyer's claim, and Lightning is not offered on identity-bound routes, routes that buy from outside sellers or long-running routes.",
      "Payments: On a server that sets `X402_LNBTC=on` or `L402=on`, the same invoice also answers the x402 exact scheme on lnbtc (on requests with no body) or an L402 challenge; each switch is off by default.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Weather and climate tools",
    items: [
      "Tools: New: degree-days, weather-anomaly, forecast-skill, seasonal-outlook, solar-forecast, solar-history and wind-power-forecast answer heating, cooling and growing degree days, a past stretch against the 1991-2020 normal, how one date's forecast moved across recent runs, weekly and monthly outlooks, solar PV energy ahead and from satellite history, and wind power for a turbine curve you can tune.",
      "Tools: New: marine-forecast (sea state and safe-to-sail windows; not for navigation), flood-outlook (a river's forecast discharge rated against its own return levels; not an official warning), air-quality-forecast (AQI and pollen), elevation-profile (terrain heights and a path's climb) and forecast-accuracy (the day-ahead forecast at a place against the reanalysis).",
      "Tools: New: climate-projection answers, for each year from 1950 to 2050, the median and range across seven high-resolution climate models of one measure at a point on land.",
      "Tools: New: climate-risk-report is a site climate risk report written by code: the 12 most recent complete calendar months against the 1991-2020 normal with degree days (its summary names the months), the 30-day river flood outlook and the 2041-2050 projection. Information only, not an engineering, insurance or investment assessment.",
      "Tools: Every new weather tool is wallet-only, carries its data license and source credit in each answer, and lists its price in `/api/pricing`.",
      "Skill packs: New: skill-energy-weather runs degree days, the weekly seasonal outlook, a solar PV forecast and a wind power forecast for one place, and skill-marine-weather runs the marine forecast, the daily weather and sun times for one point at sea; both are wallet-only and priced from their steps.",
      "Router: `/api/find` sends frost, wave height, surf and pollen questions to the weather tool that answers them.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Site climate report and weather watch",
    shownWhen: noLongerOffered,
    items: [
      "Reports: On a server that set `WEATHER_CARD_PRODUCTS=on` (removed in v2.23.0), the site climate risk report was sold by card on /reports, and a weather watch monitor on /monitors read the forecast once a day and mailed a report for each new day that met its place and rule.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Seller reputation detail, people-data checks",
    items: [
      "Router: `/api/reputation`, `/api/index?seller=` and the seller card give a verdict and one word per metric (high, medium, low or not-enough-data), with no score, sample size or count.",
      "Tools: New: seller-reputation (`GET /api/seller-reputation`, wallet-only) answers the measurements behind that summary over a rolling 30-day window: each metric's score, sample and method, paywall latency buckets, each route's price comparison and router outcome, and the day-by-day history, where delivery is a word only on a day with enough calls to score; no field counts payments, buyers or settlements.",
      "Router: Route-and-execute screens outside listings and answers for a person's data: a listing whose outputs hold people data is refused, and an answer carrying contact details the request did not supply is withheld and the call answered 502.",
      "Router: `/api/find` puts the web answer first when the listed tools only touch a question in passing, and maps more task words to the tools that answer them.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Solana tools read the chain",
    items: [
      "Tools: sol-price computes each price from a pool account on chain, converted through SOL or a dollar stablecoin; `priceChange24hPct` is null, a mint it cannot price is listed under `missing` with `missingWhy`, and a chain lane that answers nothing is a 503.",
      "Tools: sol-token-pairs, sol-token-search and sol-trending answer ranks, shares, deviations, bands, ratios and flags computed here; the pair index's own price, liquidity, volume, market cap, boost amount and profile text are withdrawn.",
      "Tools: exchanges measures each venue on its normalized volume where the source gives one and on its reported volume otherwise; the volume inflation column and a list row's centralized flag are withdrawn.",
      "Tools: coin-price-by-contract waits a minute after a refused coin list read and answers the price with its check unavailable meanwhile.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Solana token safety from the chain",
    shownWhen: rugcheckEnabled,
    items: [
      "Tools: On a server that sets `RUGCHECK_TOOLS=on`, sol-token-safety reads a mint's decimals, supply, authorities, name and symbol and the ten largest accounts' share from the chain; holderCount, launchpad, devBalancePct and devMints are null with a reason in `nullReasons`, and each answer carries its source credit.",
      "Tools: On a server that sets `RUGCHECK_TOOLS=on`, token-brief reads the computed Solana pair rows and answers an upstream outage as an outage.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Federal contractor report",
    shownWhen: contractorReportEnabled,
    items: [
      "Reports: On a server that sets `CONTRACTOR_REPORT=on`, contractor-report writes one cited, model-backed report of a company's US federal awards from public award records: obligations by fiscal year and award type, the awarding agencies, the largest prime awards and sub-awards and the recipient profiles the search matched.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Tool fixes",
    items: [
      "Tools: transcribe and v1-audio-transcriptions take `format: \"srt\"` and add a SubRip document cut from the word timings, at the same price; it cannot be combined with a named model.",
      "Tools: text-chunk bounds its chunk count and total output before it builds any chunk, and the HTML tools refuse a document nested past 512 levels before parsing it.",
      "Tools: The tools that fetch a caller's URL state their fetch size cap in their descriptions, and domain-availability states its reserved-name caveat.",
      "Tools: The Treasury yield tools read the rate archives that replaced the published CSV file.",
      "Gateway: On the nano chat tier, a named model whose input leaves no room for an answer at the tier's price is served by the tier's default model and named in `agent402_model_substituted`; `model_fallback: false` returns the error instead.",
      "Gateway: The `/v1` chat routes estimate an image input by its model family's published sizing rule, and a model that reads images in patches gets the image at high detail, sized from the picture.",
      "Gateway: The speech routes read the provider's live voice list and leave out a model or voice it no longer names; with no fresh read, the built-in tables decide.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Lower prices",
    items: [
      "Pricing: evm-rpc, tx-simulate, perp-funding, perp-funding-screener, edgar-company-facts, edgar-insider-trades, edgar-13f-holdings, image-ocr, sanctions-name, wallet-positions, wallet-pnl and meta take a lower list price.",
      "Pricing: search, search-news, transcribe, v1-audio-transcriptions, x-user-tweets and x-users-lookup take a lower list price, and summarize carries its own list price, lower than before, fitting each call to it on every fallback model.",
      "Pricing: filings-brief and the skill packs built on these tools follow their parts; `/api/pricing` lists every price.",
      "Tools: x-search-recent returns up to 10 posts per call with each author's id in `authorId`; the author's name, username and verification are no longer expanded (x-users-lookup resolves the ids).",
    ],
  },
  {
    date: "2026-12-02",
    title: "Retired preview route",
    items: [
      "Gateway: The preview chat route v1-chat-ox is retired and answers 410 naming v1-chat.",
      "Tools: exchange-rates answers per 1 USD by default; a btc base is refused with a 400 that says to use base=usd.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Report fixes",
    items: [
      "Reports: Report calls ask a model whose reasoning cannot be turned off for its lowest effort, so such a model no longer refuses a report call.",
      "Reports: A title the model writes is no longer printed twice, share counts carry thousands separators, and a placeholder written inside a code span is kept as written.",
      "Reports: The company dossier reads revenue from the concept with the latest period, so a company that moved to a newer concept no longer shows an old year as current.",
      "Reports: The research citation audit no longer reads a citation marker such as [12] as a number to verify.",
      "Reports: The insider report reads each insider's holding from the latest trade, names each distinct buyer and seller with their counts, and keeps the prompt's block names out of its prose.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Spend caps, connector and packages",
    items: [
      "Packages: agent402-mcp 0.19.0 and agent402-client 0.13.0 check and reserve each paid call against the spend caps in one step and hold it until its outcome is booked, and a call whose outcome is unknown (no answer, a redirect, or a 5xx that does not say `charged: false`) counts against the caps; earlier versions could let calls made in parallel each pass against the same remaining budget, so upgrading is recommended.",
      "Packages: agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1 for Python check and record each spend against the daily limit under one lock, so tool calls on several threads cannot each pass against the same total; both ship type information (`py.typed`).",
      "Packages: agent402-structured-tools 0.4.0, agent402-stream-tools 0.4.0, agent402-dev-kit-tools 0.3.0 and agent402-runner-tools 0.3.0 hold the spend caps to the amount a call's own 402 quotes (x402 and MPP), read before the payment fetch runs, instead of the catalog price, and take a new `x402Client` option (the @x402/core client the payment fetch wraps) that holds them to the amount signed, counting every payment one call signs. agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1 for Python do the same through `x402_client`, and with it drop a payment option that asks to stay valid for more than a day.",
      "Packages: agent402-mcp 0.19.0: `--help` prints usage and exits, `--version` prints the version and exits, the local search states how many tools matched beside the rows it returns, and a call that puts the tool's inputs beside the slug runs with them.",
      "Packages: agent402-client 0.13.0: every named error extends `Agent402Error` and carries a stable `code`.",
      "Packages: agent402-tollbooth 0.14.0: `agent402-tollbooth init` writes a config file that boots (fresh secret and admin token, owner-only permissions), `--config` starts the gate from it, `TOLLBOOTH_LIST_PATHS` serves `/.well-known/x402` naming those paths at the gate's price, and the init subpath ships type declarations.",
      "Packages: New: agent402-receipt-verify 0.1.1 checks this server's signed receipts offline against a pinned key document; earlier keys keep verifying, and a changed key is refused on refresh.",
      "Packages: agent402-action-provider 0.4.0, agent402-stream-tools 0.4.0, agent402-messages-tools 0.4.0, agent402-actions-plugin 0.5.0, agent402-dev-kit-tools 0.3.0, agent402-structured-tools 0.4.0, agent402-function-tools 0.4.0, agent402-runner-tools 0.3.0, agent402-function-calling 0.4.0, agent402-agent-loop-tools 0.4.0, agent402-worker-functions 0.2.0 and agent402-model-provider 0.8.0 require Node 22 or later, as every published package now does, and agent402-function-calling adds `agent402Toolkit` beside `agent402Tools`.",
      "MCP: The hosted connector's cacheable results under protocol 2026-07-28 carry `ttlMs` and `cacheScope`, an unknown prompt name answers -32602, and a query with no match is echoed as one quoted string.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Job-done email to the paying balance",
    shownWhen: jobNotifyEnabled,
    items: [
      "API: On a server that sets `JOB_NOTIFY=on`, a job-done email goes only to the email on the card-credits balance whose key pays the call; any other address, or a call paid another way, is a 400 before the job runs.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Credits for EU and UK buyers",
    shownWhen: creditsSalesEnabled,
    items: [
      "Credits: On a server that sets `CREDITS_SALES=on`, an EU or UK credits purchase with no confirmed VAT number is issued its credits as a consumer sale, with VAT inside the price; a business whose VAT number is confirmed is treated as one from then on.",
      "Credits: On a server that sets `CREDITS_SALES=on`, a key's balance and a buyer's daily purchases are capped in code, and a setting can only lower those caps.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Guides, pages and terms",
    items: [
      "Site: New guides: paying for an API without signing up, verifying signed receipts, x402 seller reliability, charging AI crawlers, a USDC model gateway, x402 and MPP compared, x402 facilitators, self-hosting an x402 tool server and weather for agents.",
      "Site: New pages: /search lists tools, guides and docs from a form that works without script, /refunds prints the refund clauses of /terms, /support lists where each kind of question is answered, and /sec-filings-and-crypto-stats-for-claude shows how to read SEC filings and computed crypto statistics in Claude through the hosted connector.",
      "Site: A tool page runs its published example from the browser: a proof-of-work tool solves its challenge in the page and shows the answer, and any other tool shows the route's 402 quote.",
      "Site: The home page and /start open with what the service does for you and a New here? path of three steps beside the button that adds it to your agent, and the Works on phone filter leaves out calls that run too long for the phone connector.",
      "Site: Tool pages link the guides that name their route; a tier variant's page and the thin chain and entity pages name their parent page as canonical.",
      "Site: /blog.xml is an RSS feed of the blog, every page links a web app manifest, pages whose text this server writes send Last-Modified, the footer links the source tree of the running build, and `/api/pricing` names its canonical address in a Link header.",
      "Site: Pages and package READMEs show the wallet setup command and never put a key on a command line, and the README's reference sections moved to the wiki.",
      "Site: /terms sends an unresolved dispute to the state and federal courts in North Carolina or to small claims, and keeps the class waiver as far as the law allows.",
      "Site: /trust names which chain nodes receive a wallet address or a transaction id and prints the operator session limits, and /trust and /privacy print one sentence on how a personal data breach is handled.",
      "Privacy: /privacy says what a payment facilitator receives and that it may use what it settles in its own analytics and data products, that a model call carries a keyed id derived per buyer and no wallet or identity, that the sales ledger keeps each sale's country and first-level region for tax records, and that report and monitor checkouts collect a billing address and a business tax ID.",
      "Monitors: A monitor's manage link opens the billing portal again and expires after 30 days, when it offers to mail a fresh link to the address on file; each subscription gets a yearly email naming the monitor, its price and period, and how to cancel.",
      "Site: /terms and /privacy are dated 2026-12-02.",
    ],
  },
  {
    date: "2026-12-02",
    title: "Operations and safety",
    items: [
      "Safety: An image or video request refused for depicting a minor is recorded privately for review, a reported event blocks the paying wallet, and /terms and /privacy say what is kept and what is done.",
      "Operations: An operator wind-down switch stops new credit and monitor sales while keys already issued keep paying for calls, and a wind-down run refunds each unspent balance and each unused monitor period.",
      "Operations: The Stripe webhook verifies a delivery with either of two endpoint secrets and applies an event once when two deliveries arrive together, and the pinned Stripe API version moves to the installed SDK's release.",
      "Operations: Operator views add tax and payout records.",
      "Operations: The Stellar facilitator gains `FACILITATOR_RELAY_ONLY` (off by default): it settles only a buyer-signed transfer to the requested payTo, never one from or to its own wallets or a screened address.",
      "Operations: Operator routes for money, alerts, credits, monitors and the marketplace moved from the server file into their own modules, unchanged.",
    ],
  },
  {
    date: "2026-12-01",
    title: "Computed market answers",
    items: [
      "Tools: Crypto-market, crypto-trending, crypto-global, coin-profile, coin-categories, global-defi, exchanges, exchange-tickers, exchange-rates, coin-search, rwa-markets, rwa-asset and rwa-issuer answer figures computed here (shares, ranks, percentiles, ratios, bands and flags) and state each formula in `method`; the price, market cap, volume, supply and percent-change fields they returned are withdrawn, and each answer names them in `withdrawn`.",
      "Tools: Crypto-price and price-coingecko keep the price and add `ageSeconds`, `agreement` and `referenceChange24hPct` (a 24h change computed from the second source); their 24h change, volume and market cap fields give way to bands and a turnover ratio. coin-price-by-contract keeps the price with `stale`, `move24h` and, for a token of a coin the second source lists, `divergencePct`.",
      "Tools: Exchange-rates answers fiat and commodity crosses per 1 USD by default, each fiat row checked against the reference rate; `perBtc`, the crypto rows and the BTC base are withdrawn. coin-profile no longer returns a description, and rwa-markets takes `q` to find an asset by name or symbol and rwa-issuer takes `name`.",
      "Tools: rwa-list and rwa-issuers are retired and answer 410 naming rwa-markets and rwa-issuer.",
    ],
  },
  {
    date: "2026-12-01",
    title: "Unclaimed refunds",
    items: [
      "Refunds: An owed refund not repaid within three years is reported and paid to North Carolina's unclaimed property program, where the owner can claim it; /terms says so in its refund section.",
      "Refunds: `/api/refunds/lookup` reads `remitted` for an amount reported that way, says where the owner can claim it and that the owner can write to us for the report reference; the OpenAPI document, /llms-full.txt and the FAQ list `remitted` among the refund statuses.",
      "Refunds: A refused resend of a payment whose refund was reported that way reads `remitted` in `refund.status`, never `owed`.",
      "Privacy: /privacy keeps the record of an amount reported as unclaimed property for five years after the report, and says that no AWS Marketplace buyer id is written to any store or log: the ids of the last ten sales stay in the server's memory, until later sales replace them or it restarts.",
      "Operations: An operator report lists the owed refunds presumed abandoned by the unclaimed-property cutoff being prepared or filed, with counts and totals and no payer address (a refund blocked under a sanctions hold is listed apart, labeled as blocked property that is not remitted to the state, and left out of those totals), and the unspent prepaid credit balances with no activity for three years by that cutoff, as counts and totals with each key's id; a refund or a credit balance reported to the state is recorded as remitted with its report reference, and a remitted balance can no longer be spent.",
      "Operations: From July 1 a refund that report lists is held by the refund job until it is recorded as remitted, and the `unclaimedReport` word on `/api/gateway-status` reads due while a listed refund or credit balance waits, and overdue once the November 1 due date of the earliest report that listed one has passed; the status probe and the heartbeat page on both.",
      "Site: /terms and /privacy are dated 2026-12-01.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Credits by code",
    shownWhen: creditsSalesEnabled,
    items: [
      "Credits: On a server that sets `CREDITS_SALES=on`, buying a credits pack takes a six-digit code emailed to you, and the thanks page shows the new key once.",
      "Site: On a server that sets `CREDITS_SALES=on`, prepaid credits are linked across the site, and a 402 body names the credits page in `cardCredits` on routes a credits key can pay.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Revenue by payment source",
    items: [
      "Revenue: An operator view breaks sales down by payment source; the public pages show totals only.",
      "Revenue: AWS Marketplace sales now count in public totals; no public reader returns an AWS sale's payment id or buyer detail.",
      "Index: A route listed by an outside seller is no longer read as a personal-data product because a phrase crosses a comma or a list break, and a route the router cannot buy carries no `executeVia`.",
      "Index: While the database-backed directory is still filling after a restart, `/api/index/tools` and /marketplace/tools answer warm-start with a retry, not a partial total marked ready.",
      "API: A refused job-done notice URL answers in full sentences.",
      "Operations: The scheduled marketplace presence check buys a browser-session listing with a session it opens and closes in the same call, and a route that cannot be bought there no longer keeps its issue open.",
      "Operations: The Solana seller board's rebuild stops at its time bound, keeps what it counted and works in small pieces, so a busy wallet's backlog no longer holds the server.",
      "Site: /terms, /privacy and the DPA are dated 2026-11-30 and, with /company, NOTICE, the CLA and the package license files, name Havok Holdings LLC (formerly CardHavok LLC).",
    ],
  },
  {
    date: "2026-11-29",
    title: "Wallet tools, browser sessions, one-command setup",
    items: [
      "Tools: New: wallet-positions returns an EVM address's balances on Base, Ethereum, Arbitrum, OP Mainnet and Polygon, its Aave v3 position and its Uniswap v3 positions; a chain it could not read is listed with its state, never as empty.",
      "Tools: New: wallet-pnl returns an address's realized and unrealized profit and loss per token over a recent window, on an average-cost basis; a lot it cannot price is null with the reason. Information only, not investment advice.",
      "Tools: New: token-top-traders lists the most active traders of a token by volume over a recent block window on Base or Ethereum. Data only, not a rating or a recommendation.",
      "Tools: New: browser-session runs a paid multi-step browser session, one paid step at a time; a session belongs to the wallet that opened it, lasts at most ten minutes, never types into a password, one-time code or payment card field, reads `robots.txt` before every page and does not solve CAPTCHAs or get past bot detection.",
      "Tools: cert-transparency asks the certificate log again when it returns an empty list, and answers 502 rather than an empty result when that list may not have been finished.",
      "Tools: Chain tools on a server with a keyed RPC lane read from it and from each chain's own public endpoint; the raw relays read only the chain's own endpoint and answer 503 with Retry-After when it refuses.",
      "Router: `/api/find` and the connector's `catalog.find` mark a weak match when the top result does not cover the thing asked for, and tasks this server does not sell point to an indexed outside seller when there is one.",
      "Packages: agent402-mcp 0.18.0: `npx agent402-mcp init` sets up Claude Code, Codex, Cursor and OpenCode in one command, shows each config change before writing it, can create a local spending key and ends with one free test call.",
      "Packages: New: agent402-worker-functions for JavaScript and Python gives a GAME agent this server's search, find and call functions and one function per flagship tool. The JavaScript package pays through agent402-client under its spend caps; the Python package pays through the caller's own x402 fetch, with its ceilings checked against listed prices. Proof-of-work tools run free in both.",
      "Site: The stop link in a job-done or follow-up email and the unsubscribe link in a free alert email open a confirm page; a mail app's one-click unsubscribe still works.",
      "Operations: A slow unpaid request body is cut only when another request needs its room, so a large connector message on a slow link completes.",
      "Operations: The model price check waits one more run before it pages on a cost row that only sits too high, and pages on every other result at once.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Stock token prices, inline images, phone filters",
    items: [
      "Site: /start's phone card has an Add to Claude install link, a copy button for the connector address, a QR code, the first prompt that checks the connection and a captioned video of the phone steps.",
      "Site: /tools filters for free tools, paid tools and tools that work on a phone; the filters work from the page address with no script.",
      "Site: Google Analytics counts the steps of the phone setup on /start, never what was copied, and sends nothing after analytics consent is withdrawn.",
      "Tools: New: stock-token-price returns a listed tokenized-stock token's price on Robinhood Chain from this server's own reads of its USDG pools; a 24-hour figure the stored bars do not span is null with a reason. A token price, not an exchange price; information only, not investment advice.",
      "Tools: New: stock-token-history returns daily UTC open, high, low, close and volume for a listed tokenized-stock token, and says partial with the reason when the stored bars cover fewer days than asked. A token price, not an exchange price.",
      "Tools: Image, OCR and barcode tools take an image inline, as a data: URL or base64, as well as by URL, and images-to-pdf takes a list of inline images; nothing is fetched for an inline image.",
      "Tools: us-macro-series reads its Federal Reserve Board H.10 exchange-rate and H.15 interest-rate series from each release's own XML file, read as a stream, as it reads H.6.",
      "Index: A seller whose documents are unchanged since the last crawl keeps its listed routes and labels without a new parse or a new stored row.",
      "Index: A route whose own 402 requires the x402 payment-identifier extension in a shape the router's buyer cannot fill carries `unfillableExtension` and reads `extension_unsupported`, so the router does not buy it; nothing counts against the seller.",
      "Router: A purchase from an outside seller whose 402 declares the x402 payment-identifier extension carries one id of its own on every resend; a declaration this buyer cannot satisfy is refused before anything is signed.",
      "Operations: A seller board rebuild that reaches its time bound stops at its next checkpoint and keeps its cursors and its published board.",
      "Operations: The scheduled marketplace presence check also buys, once per absence and under its own run cap, a listed route priced above the keep-alive ceiling and a hosted connector listing that dropped out.",
    ],
  },
  {
    date: "2026-11-29",
    title: "HEIC photos",
    shownWhen: heicDecodeEnabled,
    items: [
      "Tools: On a server that sets `HEIC_DECODE=on` (off by default), the image tools, image-ocr, barcode-decode and images-to-pdf read HEIC photos; with it off a HEIC photo answers 415, uncharged, and image-exif reads its EXIF either way.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Pay in CASHCAT on Robinhood Chain",
    shownWhen: cashcatAcceptOn,
    items: [
      "Payments: On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, the 402 of a flat-priced route on Robinhood Chain can also carry an accept in CASHCAT, paid through Permit2 at the chain's own pool prices; with no trusted price that accept is left out while every other accept stays offered.",
      "Payments: The CASHCAT accept is offered only on routes priced at least `ROBINHOOD_CASHCAT_MIN_PRICE_USD`, and is left out for a while when its failed settles cost too much gas; USDG stays offered, nobody is refused, and the cashcatQuote word on `/api/gateway-status` reads paused while every 402 is without it.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Job-done notices",
    shownWhen: jobNotifyEnabled,
    items: [
      "API: On a server that sets `JOB_NOTIFY=on`, an async job or a connector task can name an https URL for one signed POST, and an async job paid with a card-credits key can ask for one plain message to that balance's email, sent when it ends; the notice names the job and its final status, never the result.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Credits spend view",
    shownWhen: creditsSalesEnabled,
    items: [
      "Site: On a server that sets `CREDITS_SALES=on`, a credits key holder can read the key's balance, today's spend against its limits, its latest activity and each connected app's day at /credits/spend.",
      "Site: On a server that sets `CREDITS_SALES=on`, /credits/spend links a wallet payer to the my-usage tool, which reads that wallet's own paid calls, receipts and refunds.",
    ],
  },
  {
    date: "2026-11-28",
    title: "Shorter pages, clearer answers",
    items: [
      "Site: Tool pages are shorter: a short lead, one line per fact under \"Errors and behavior\", and related tools and skill packs as linked names.",
      "Site: A tool page's lead ends at a sentence or clause boundary, and on a phone an address in its parameter table breaks at the line's end.",
      "Site: Skill pack pages list their tools in a table with each tool's route; the full pack text is still served to agents by the API and MCP.",
      "Site: Skill pack prompts state each pack's budget as its listed price and each tool's proof-of-work eligibility as listed.",
      "Site: /changelog shows the 30 most recent entries, with older entries at /changelog/archive, and /docs/api is a short index of the API references.",
      "Site: Long pages such as the changelog archive bind their line wraps in short turns, on first load and on resize, so the page stays responsive while it finishes.",
      "Site: The home page, /sell and /docs open with short answers and keep detail one tap away; /status shows rails in a table; the Transactions page (/revenue) leads with its figures.",
      "Site: /privacy and /terms open with a summary and a jump list and are dated 2026-11-28; the full text below them is unchanged and governs.",
      "Site: Two new pages: SEC Form 4 insider trades by API at /insider-trades-api, and a guide to agent-to-agent payments over x402 at /guides/agent-to-agent-payments, whose sample sets a per-call ceiling.",
      "Site: A new page at /crypto-history-stats-api covers the routes that answer a coin's history as computed figures, not a price series.",
      "Site: /company lists the official Agent402.tools packages and endpoints; the same list is in the README and in `/.well-known/x402` (field `official`).",
      "Site: /start has an \"On your phone\" path: add the connector from a phone's browser, use it in the Claude app, and check it with one free first prompt.",
      "Site: The FAQ answers \"Is it free?\", \"Do I need crypto?\", \"Does it work on my phone?\" and \"Is my data safe?\".",
      "Site: New page /recipes: prompts to copy into an AI app, each with the tool it runs and its catalog price.",
      "Site: The FAQ's data answer matches /privacy: a tool's input goes to the outside source the lookup needs, and a model-backed tool's input goes to its model provider.",
      "Site: /start and /recipes offer card payment only while a card offer is on sale; with the credits connector off, /recipes says paid recipes run from a computer with a wallet.",
      "Site: /start notes that on Team and Enterprise plans an Owner adds the connector.",
      "Site: /terms asks that a generated clip of a real person have that person's consent and be disclosed as AI-generated, and that a buyer ask the same of its own users.",
      "Index: The index crawler sends one seller route at most one unpaid price request a week, with one more only after an error or a changed stated price; registering again still reads at once, and /crawler says the same.",
      "Index: A large document read from a seller or a registry is parsed in a separate process with its own memory limit; one that ends that parser or is too large is not parsed, and the previous listing is kept unchanged.",
      "Tools: `/v1/videos/generations` has a higher list price, shown on `/api/pricing` and in its 402.",
      "Tools: ip-info is named \"IP address type and reverse DNS\"; its route and answer are unchanged, and `/api/find` answers a reverse DNS or PTR lookup search with it.",
      "Tools: An image prompt the provider's content filter stops answers 422 with reason `content_filtered`, in place of the earlier 400 or 502; a provider outage keeps its 5xx answer.",
      "Tools: Tool pages for the tools with the longest descriptions show a shorter summary, while their listings and API descriptions are unchanged.",
      "Tools: crypto-history, coin-ohlc and coin-market-chart-range answer look-back statistics computed from a coin's history and no longer return the price series or candles.",
      "Tools: coin-history answers what changed since a date in place of the dated price snapshot.",
      "Tools: token-price-history answers the same look-back statistics for a token and no longer returns price points.",
      "Tools: EDGAR tools, reports and pages share one pace of at most 8 requests a second to the SEC's hosts; a call whose read cannot get its turn in time answers 503 with Retry-After and is not charged on x402.",
      "Tools: New: `POST /api/image-animate` turns a still picture and a motion prompt into one silent 4-second 720p clip that opens on the picture, model-backed and priced flat per clip.",
      "Tools: Video generation answers 422 with reason `content_filtered` when the provider's filter refuses the request at submit, not only when a job fails.",
      "Tools: New: `name-records` returns the statements Wikidata records for a name, the US trademark serial numbers it records and the Commons file page's author, license and restriction tags, each with its source link; the answer makes no determination of ownership or permitted use.",
      "Tools: cert-transparency waits up to 18 seconds for its certificate log across all of a call's reads, so a slow but healthy log is served.",
      "Tools: A ticker pack whose payment is settled before its work no longer fails because one of its report legs met this server's own pace of EDGAR reads.",
      "Tools: A skill pack with no successful step names each failed step in the answer's `pack` and `failedSteps` fields.",
      "Tools: Image-to-video and text-to-video calls end inside the payment's own time, the picture's download included; a clip cut off by that time is kept for the same request to collect.",
      "Tools: Image-to-video refuses a picture whose pixel data cannot be read before anything is sent to the provider.",
      "Tools: name-records and wikidata-entity make one Wikimedia read per host at a time across all callers, taking fair turns so one caller's burst never refuses another's read.",
      "API: `/api/find`, `/api/route` and route-and-execute read a task that asks for IP geolocation as a miss (`capabilityGap` names it) unless a listed tool is named for it; route-and-execute answers 404 for it without running or charging anything.",
      "API: `/api/find` and `/api/route` no longer read the query word \"add\" inside \"address\", so \"add two numbers\" is answered with the calculator.",
      "API: `/api/find`, `/api/route` and route-and-execute read a task that asks only for a coin's price on a past date as a miss (`capabilityGap` names it) unless a listed tool is named for it.",
      "API: route-and-execute answers 400 naming the missing fields when a call to a chat completion lacks the fields the seller requires and no other candidate can take it, before any purchase.",
      "API: route-and-execute no longer asks a chat-room message route for `model` and `messages`.",
      "API: `/api/find` and `/api/route` answer \"current bitcoin price\" (and btc, ethereum, eth) with crypto-price and a coin's volatility with crypto-history.",
      "API: `/api/find` and `/api/route` read arithmetic written in words (\"5 plus 7\", \"seven minus five\", \"6 times 7\") as the calculator's task.",
      "API: `/api/find`, `/api/route` and route-and-execute read a task that asks only for a stock's price history as a miss (`capabilityGap: \"stock-price-history\"`) while no stock history tool is listed; route-and-execute answers 404 without running or charging anything.",
      "API: On the hosted connector, a paid tool asked without payment and a free tool past its limit say what to do next, and every limit says when it resets.",
      "API: `/llms.txt` names the image routes whose payment can settle before their work; a video route never is.",
      "API: A self-hosted `FREE_MODE` server's free-limit message names only the limit and when it resets.",
      "Operations: The operator view of `/api/gateway-status` shows a projected-runway word for each spending and fee wallet a low-balance alarm already reads (`FUNDING_RUNWAY_DAYS`), and can watch other wallets by public address (`FUNDING_WATCH_ADDRESSES`); it moves no money and refuses nothing.",
      "Operations: `/api/gateway-status` carries a `crawlParse` word for the crawl's document parser; a registry whose whole list could not be parsed reads `registry-kept` and pages one issue.",
      "Operations: A seller whose document keeps ending the parser stops having its previous listing kept after three such reads or six hours, and its entry reads as the seller's failed read.",
      "Operations: Reads of SEC filings share one pace across the server's processes, so a deploy's overlap stays under the SEC's rate.",
      "Operations: A crawl cycle in which no seller's documents changed no longer rebuilds the route index or the directory.",
      "Operations: The router's seller index frees each replaced listing after a crawl in which nothing changed and finds a listing again once a read error clears.",
      "Packages: agent402-mcp 0.17.2 is published for the MCP Registry under tools.agent402/agent402, a name verified against the agent402.tools domain; the earlier name stays resolvable.",
    ],
  },
  {
    date: "2026-11-28",
    title: "Tool page payment sentence",
    shownWhen: settleFirstCopyOn,
    items: [
      `Site: On a server that does not set \`GATEWAY_SETTLE_FIRST=off\`, a tool page shows the sentence about calls ${SETTLE_FIRST_MARK} only on the routes that can be paid first.`,
    ],
  },
  {
    date: "2026-11-28",
    title: "Funding screener reads every page",
    items: [
      "Tools: funding-screener reads the derivatives list page by page down to the call's open-interest floor; a read that stops early says so in `scan`, `complete` and `truncated`.",
    ],
  },
  {
    date: "2026-11-27",
    title: "Stellar refund proof",
    items: [
      "Payments: A refund owed on a Stellar payment is proven by the transaction the debt recorded, and a buyer who paid again after the failed call is no longer held for review.",
    ],
  },
  {
    date: "2026-11-27",
    title: "ASN lookups, video filter answers",
    items: [
      "Tools: asn-info is named IP to ASN lookup and no longer answers geolocation searches: its country is the one the regional registry records for the address block, which the fraud-signals pack reads as `registryCountry`.",
      "Tools: asn-info asks a public resolver too when this server's own resolver has not answered within one second, and `ownerLookup` names the query when the owner name cannot be read.",
      "Tools: `/v1/videos/generations` answers 422 with reason `content_filtered` when the provider says its content filter may have stopped the clip; a provider outage still answers 502.",
      "API: A Stripe webhook whose signature does not verify is answered a fixed message.",
      "Site: /privacy is dated 2026-11-27: an asn-info lookup also goes to a public resolver when this server's own resolver has not answered within one second.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Summaries, receipt checks, token brief",
    items: [
      "Tools: summarize returns a short summary of a web page (`url`) or of text you send (`text`). The summary is AI-generated: a third-party model writes it, and the answer carries `aiGenerated: true`.",
      "Tools: receipt-verify checks a signed receipt against the keys this server publishes and, when you send them, against the answer and the request it names, free through proof of work.",
      "Tools: token-brief writes a token's own name and symbol into its Markdown as inert text, so no heading, link or table syntax in a name renders.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Bring your own key",
    shownWhen: upstreamKeyAnyTool,
    items: [
      "API: On a server that sets `UPSTREAM_KEY=on`, github-repo takes your own GitHub token in the `X-Agent402-Upstream-Key` header with an x402 payment and sells the call at the own-key price, the catalog's lowest flat price. The key is sent only to GitHub, used for that one call and never stored. A key GitHub refuses answers 401 or 403 with `charged: false`, a key that arrives over plain HTTP answers 400 and is not used, and after 5 refused keys in 15 minutes the header answers 429 with Retry-After while the same call without it stays on sale.",
      "Site: On a server that sets `UPSTREAM_KEY=on`, /terms and /privacy each carry an item about a key you send for another service, dated 2026-11-26.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Site search endpoint",
    items: [
      "API: `/.well-known/search` answers the same search as `/api/find`, by GET with `?q=` or QUERY with the task in the body, and every page names it in `agent:search` meta tags.",
      "API: A search for `readclean` finds extract, and one for cleaning junk out of text or logs finds the text hygiene pack.",
      "API: `POST /api/receipts/verify` answers 400 naming `request.body` when the request sent with a receipt nests more than 64 levels deep.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Seller index price check",
    items: [
      "Index: The unpaid price check skips a route the seller's own documents mark free, sends a POST only to a route they mark paid, and waits days before asking again a route that answered without a 402.",
      "Router: The router lists some outside sellers without buying from them: such a seller reads `listed_only` on its index row and a buyer can pay it directly.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Page counter",
    items: [
      "Site: The page counter's loader records no session and shows no survey unless its configuration says exactly otherwise, and reads only on/off switches from the page.",
    ],
  },
  {
    date: "2026-11-26",
    title: "MCP protocol versions",
    items: [
      "MCP: The hosted connector at `/mcp` answers clients that name an earlier protocol version (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, or the SDK's 2024-10-07) in the request body as well as the header.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Stock history",
    shownWhen: stockHistoryShown,
    items: [
      "Tools: On a server that sets `STOCK_DATA_PROVIDER=databento`, under that operator's own Databento data license, stock-history returns daily bars from the DBEQ venues (IEX, NYSE Texas (formerly NYSE Chicago), NYSE National), at least 24 hours old: each answer says `consolidated: false`, names the venues and gives `latestAvailable`. Not consolidated market data; information only, not investment advice.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Model retirements",
    items: [
      "Models: Calls naming `gpt-5` or `o3` are served by `gpt-6.1-sol`, `gpt-5-mini` by `gpt-6.1-terra` and `gpt-5-nano` by `gpt-6-luna`, the successors OpenAI names, from their 2026-12-11 retirement, and `gpt-5-pro` and `o3-pro` by `gpt-6.1-sol-pro`, the pro mode of OpenAI's named successor; `anthropic/claude-opus-4.5` moves to `anthropic/claude-opus-5.5` from 2027-01-22.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Holidays and money stock",
    items: [
      "Tools: public-holidays gives local and English holiday names through 2027-01-31 and English names only after; us-macro-series reads M1 and M2 from the Federal Reserve's H.6 release file, with the same values.",
    ],
  },
  {
    date: "2026-11-26",
    title: "Privacy",
    items: [
      "Site: /privacy is dated 2026-11-26: a refused paid attempt is recorded (route, network, reason, amount quoted, time, and the payer only when the payment verified) and kept 90 days; a signed export or erase request for a wallet includes those records; and a search on `/.well-known/search` that finds no tool is kept as text, as one on `/api/find` is.",
    ],
  },
  {
    date: "2026-11-25",
    title: "Rate limits",
    items: [
      "API: Every 429 this service answers carries Retry-After, in whole seconds.",
    ],
  },
  {
    date: "2026-11-25",
    title: "Region block: unreadable locations",
    shownWhen: sanctionsGeoBlockEnabled,
    items: [
      "Payments: A paid request whose location header arrives repeated with different values or malformed is answered 451 with reason `location_unreadable` (`SANCTIONS_GEO_BLOCK`, on by default) before any payment is verified (`charged: false`); an unpaid request is served as before.",
    ],
  },
  {
    date: "2026-11-25",
    title: "Region block",
    shownWhen: sanctionsGeoBlockEnabled,
    items: [
      "Payments: A request from a region under comprehensive U.S. sanctions, or from a country this service does not serve, is answered 451 with reason `unavailable_in_region` before any payment is verified or settled (`SANCTIONS_GEO_BLOCK`, on by default). An x402 payment's answer says nothing was charged (`charged: false`); a Tempo push credential's answer says the transfer it names was not claimed (`transferClaimed: false`). /health and the legal pages answer from anywhere.",
    ],
  },
  {
    date: "2026-11-25",
    title: "Terms, AI marks, Solana fields, refund lookup",
    items: [
      "Site: /terms and /privacy are dated 2026-11-25. A change to the terms applies to calls and purchases made on or after the date it is posted with, never to a dispute that arose before it, and an active subscription keeps the price it was bought at. If the hosted service stops, an unspent prepaid balance is refunded to the card that bought it and any amount owed is repaid under the refund terms.",
      "Tools: A generated image or MP3 file carries the AI-generated mark inside the file (XMP in PNG, JPEG and WebP, an ID3 tag on an MP3 that has none); a file that already carries content credentials or its own XMP is passed through unchanged.",
      "Tools: The Solana token tools and the token brief no longer return the token index's own verified flag or organic score (token.isVerified, organicScore, organicScoreLabel) or a report's verification block.",
      "Payments: The refund lookup answers `held` for a refund that is recorded and held for review and has not been paid, where it answered none before.",
    ],
  },
  {
    date: "2026-11-24",
    title: "Computed market screens",
    items: [
      "Tools: The market screens built on CoinGecko data answer only what they compute and state each formula in a `method` field; the source's own prices, volumes, market caps, liquidity, funding rates, basis, open interest and percent changes are no longer returned, on the `/ref` and /aws copies too.",
      "Tools: exchange-spread no longer returns medianPriceUsd, volumeWeightedPriceUsd or each venue's bidAskPct; it returns volumeWeightedVsMedianBps and, per venue, pricePercentile and quoteWidthVsMedian.",
      "Tools: funding-screener no longer returns each venue's fundingPct and basisPct, the funding and basis minPct and maxPct, or openInterest.totalUsd; it returns each venue's annualizedPct rounded to 0.01, percentile, basisVsMedianPct and flags (extreme-positive-funding, extreme-negative-funding, far-from-median), annualizedMedianPct, basis.rangePct and openInterest.tier in each answer.",
      "Tools: dex-pool-health no longer returns liquidityUsd, volume24hUsd, lockedLiquidityPct, `activity24h.trades` or the recent trades' medianUsd, p90Usd and largestUsd; it returns a 0-100 healthScore from five stated components, liquidityTier, `activity24h.tier` and buySellRatio, and p90ToMedian and largestToMedian.",
      "Tools: defi-screener no longer returns each token's change24hPct, change7dPct and athDrawdownPct or categoryTotals.marketCapUsd; it returns change24hPercentile, change7dVsCategoryPct, change7dPercentile, athDrawdownBand and capWeightedChange7dPct. chain-board no longer returns change24hPct, athDrawdownPct or market.change24hPct; capRank is its own place among the 250 largest coins, and it returns change24hPercentile, athDrawdownBand and market.outpacingMarketSharePct. dex-volume-board no longer returns totals.volume24hUsd or totals.liquidityUsd in its answer.",
      "Tools: stablecoin-peg no longer returns each coin's price, high24h, low24h and marketCap; it returns capRank and marketCapSharePct. token-diligence no longer returns each row's market block, supply counts or rank, or the market caps in its byMarketCap ranking (the order stays).",
    ],
  },
  {
    date: "2026-11-24",
    title: "Source terms, neutral names, MCP flagships, package names",
    items: [
      "Tools: fred-series (us-macro-series) and fred-release-observations (us-macro-series) are retired and answer 410 naming that replacement, which takes the same inputs and gives the same answer; the macro-snapshot skill pack replaces fred-snapshot, whose route answers 410 naming it. The tools serving New York Fed rates are not offered for resale through a third party, and say why.",
      "Tools: market-calendar compiles its calendars from public sources, and every answer names them, carries their credits and says the facts are not exchange data; the HKEX day has its 12:00 to 13:00 break.",
      "Tools: settlement-calendar cites each rail's rule to public sources and carries their credits; CHAPS answers no longer state operating hours.",
      "Tools: token-safety, token-risk and token-risk-pro compute every token fact here from chain reads, a simulated trade that sends nothing and the Sourcify ABI; a fact not computed is null with its reason in limits, Celo joins the report chains, and an unsupported chain answers 422 naming the supported ones.",
      "Tools: token-safety no longer returns a verdict: its verdict, because, blocking and warnings fields are removed, and each answer lists the named facts found (flags), what could not be checked (unknown), its sources and limits, and a notice that these are facts and not investment advice. token-risk, token-risk-pro, the Solana token tools and the token brief follow the same rule and never pass through a source's score, risk levels or verdict words.",
      "Tools: fx-rate, fx-historical, fx-timeseries and fx-dashboard say before payment and in every answer that the ECB reference rates are available free of charge at ecb.europa.eu, and each answer says whether its rate is the ECB's own or computed from it (`rateBasis`).",
      "Tools: search-suggest keeps each prefix's suggestions for a day, and every answer carries the license link and says it is not affiliated with the Wikimedia Foundation.",
      "Tools: tts, tts-lite, tts-hd, v1-audio-speech and dub say before payment and in every answer that the voice is AI-generated (`aiGeneratedVoice`, or the X-AI-Generated header on audio bytes).",
      "Tools: earthquakes, the openFDA tools and geo-lookup answers carry the credit line their sources ask for.",
      "Tools: rwa-markets says why a reference rate is missing (referenceStatus read, rate_table_unreadable or rate_not_listed) and never reports a missing rate as 0.",
      "Tools: image-ocr runs on `tesseract.js` 7 and reads its lines from the recognized page tree.",
      "Tools: The professional article report takes a neutral name, and the reports on an issuer carry a line that they are not investment advice.",
      "Gateway: Speech and transcription answers name agent402 in their provider field; the model field still names the model that ran.",
      "Gateway: The pro and premium chat tiers list their server tools as agent402:web_search, agent402:web_fetch and agent402:datetime on `/v1/models`; the earlier type names are still accepted on input.",
      "Gateway: `/v1/models` names the web search engine of agent402:web_search and of the grounded tier as agent402-web; a request may name engine \"agent402-web\", and any other engine is refused as before.",
      "Payments: A refusal says nothing was charged only on a call answered to its own caller; a step inside a charged answer does not print it, and a delivered answer never carries it.",
      "Payments: The Algorand seller catalog builds in the background at boot and refreshes on its own schedule; a route-execute call that meets a cold catalog waits only within its payment window, then answers an uncharged 503 with Retry-After.",
      "Payments: A server that sets `INK_RELAYER_KEY` settles an Ink payment through its own relayer after the listed settlement providers, only after a refusal that moved nothing.",
      "Payments: Tempo payments from a configurable account envelope are read and screened like any other, a subscription key authorization carrying a high-s signature is refused, and Stellar payments are read with stellar-sdk 17 and @x402/stellar 2.32.",
      "Payments: Rate limits read every spelling of one address (IPv6 case, leading zeros, an IPv4-mapped form) as one key.",
      "Payments: Chain reads default only to endpoints whose terms permit commercial use; a chain with no such public endpoint reads the keyed lane when one is set.",
      "MCP: The hosted connector and agent402-mcp list `pdf.markdown`, `macro.series` and `weather.current` as flagship tools in place of `web.search`, `web.news` and `web.answer`; the earlier names still run their catalog tools and are not listed.",
      "MCP: The hosted connector lists every tool under a plain name (catalog_search for `catalog.search`) at `/mcp?tool_names=underscore`, for hosts that refuse a dot in a tool name; either spelling runs.",
      "Site: `/llms.txt`, /agents.md and `server.describe` open with SEC filings as the first call (edgar-filings, then edgar-company-facts), and the integration pages use the SEC tools in their examples.",
      "Site: /terms adds a section on third-party names and marks, linked from every page's footer, and pages that name another owner's mark print that owner's notice. /terms also asks a buyer who offers synthetic speech to its own users to pass the AI-generated disclosure on.",
      "Site: Chains are named in plain text, and published prose names no settlement counterparty.",
      "Site: A /docs slug typed in another case 301s to its canonical path, a retired route's 410 suggests its declared replacement first, then tools in its category, /aws/start states the sanctions eligibility /terms sets and lists settlement-calendar with the calendars, and /crawler lists the search-suggest User-Agent.",
      "Site: The server images install dependencies in a builder stage and ship no compiler; the server moves to undici 8, better-sqlite3 13, jsdom 31, TypeScript 7 and mppx 0.21.",
      "Operations: The scheduled checks page when the holiday source's commercial terms lapse, and the paid canary reads its Monad funding on the keyed lane without printing the key.",
      "Packages: The framework packages take neutral names, same API: agent402-function-calling 0.3.0 (was agent402-openai-tools), agent402-messages-tools 0.3.0 (agent402-anthropic-tools), agent402-stream-tools 0.3.0 (agent402-ai-sdk), agent402-structured-tools 0.3.0 on npm and 0.2.0 on PyPI (agent402-langchain), agent402-function-tools 0.3.0 (agent402-llamaindex), agent402-dev-kit-tools 0.2.0 (agent402-google-adk), agent402-agent-loop-tools 0.3.0 (agent402-strands), agent402-action-provider 0.3.0 (agent402-agentkit), agent402-runner-tools 0.2.0 (agent402-openai-agents), agent402-actions-plugin 0.4.0 (elizaos-plugin-agent402) and agent402-model-provider 0.7.0 (agent402-openclaw, CLI `agent402-model-provider`). Each earlier name's last release depends on its new name, re-exports it and prints a one-time notice.",
      "Packages: agent402-mcp 0.17.1 lists the new flagship tools. Package license files and author fields name Cardhavok LLC (doing business as Havok Holdings LLC); agent402-mcp 0.17.1, agent402-client 0.12.2 and agent402-tollbooth 0.13.1 carry them. The tollbooth README cites Coinbase's own documentation for its Coinbase Business section.",
      "Packages: agent402-tollbooth 0.13.2 gives every Tempo challenge a random `opaque` value bound into its id, so paying one challenge never refuses another minted in the same millisecond.",
    ],
  },
  {
    date: "2026-11-24",
    title: "Chain reads, source credits, caller URLs, receipts by token",
    items: [
      "Tools: evm-rpc, eth-call, chain-storage and event-logs read Base, and other chains answer 400, as the x402 toolkit's chain reads do on Monad; wallet-balances reads this server's own RPC lanes, onchain-sql-schema is served from the schema kept here, and the signature lookups read Sourcify's signature database.",
      "Tools: whois answers registration facts computed from the registry record, domain-availability returns no record fields and holds a daily cap per registry, archive-snapshot answers a computed Wayback Machine link without asking the archive, cert-transparency makes its second search only with its key, and search-suggest reads Wikipedia's opensearch.",
      "Tools: Answers carry their source's credit where the source asks for one (crt.sh, Team Cymru, Hyperliquid, RugCheck, EAS and Wikipedia), and contract source answers carry each file's license; the catalog text and the 402 samples are unchanged.",
      "Tools: A tool that reads a URL the caller names sends the Agent402-Fetch token in its User-Agent and honors `robots.txt` for that token.",
      "Payments: The report products settle first under the same plan as the `/v1` routes, and a streamed answer's signed receipt is kept and fetched at `/api/receipt/<token>`, by the random token its response head names, never by its settlement.",
      "Payments: An x402 payment that a settlement provider's compliance check, or this server's own sanctions screening, refuses is final: it is not sent to another settlement provider, it is not charged, and its 402 says so (reason settlement-compliance-refused).",
      "Site: /terms adds a model outputs section and a clause on caller-named URLs, and /crawler describes those reads. The lead sentence scopes signed receipts to successful direct calls. /start shows the wallet new command for a first wallet.",
      "MCP: The connector sign-in answers every token it cannot accept with 401 invalid_token.",
    ],
  },
  {
    date: "2026-11-24",
    title: "Open data credits, resale clearance, status, pages",
    items: [
      "Tools: sahm-rule, cpi-yoy, unemployment-rate and fed-funds read the Bureau of Labor Statistics and the Federal Reserve Bank of New York directly, and each answer's `credit` names its publisher.",
      "Tools: world-bank-indicator serves only CC BY 4.0 and CC0 indicators, with the World Bank's credit and license in the answer, and answers 422 for any other; world-bank-search, barcode-lookup (Open Food Facts) and country-info (ODbL, /data/countries.json) answers carry their source's credit and license.",
      "Tools: fema-disasters names OpenFEMA as its source.",
      "Tools: A metered route's quote counts each piece of the input as at least one token per eight characters.",
      "Payments: A tool is sold through a referral link only when its sources are cleared for resale through a third party, or it reaches none; a referral payment from a blocked wallet is refused, as is every one while the screening list cannot be read.",
      "Payments: A card dispute closed for review keeps its key frozen until it is resolved, and /terms states where a fraud-warning refund goes.",
      "Site: /status reads a rail left out of the latest canary as unknown, with its age, and the settlement gas word clears only past the floor plus a margin.",
      "Site: While the server sheds load, the x402 manifest, `/openapi.json`, `/llms.txt`, /llms-full.txt and `/api/pricing` answer their last good copy.",
      "Site: `robots.txt` lets the named AI agents fetch the proof-of-work challenge, public report pages are served with the report drawn, the home page heading names x402 and MPP, the playground loads a picked tool's form on demand, insider pages show per-insider totals, a page with too little to show is not indexed, and the credits and sign-in pages share the site shell.",
      "Packages: agent402-tollbooth 0.13.0, a minor release, answers `--help` and `--version`, ships its `deploy/` files, and charges a request with an empty User-Agent, except a GET or HEAD of a health path (`healthPaths`, default `/healthz` and `/health`; `TOLLBOOTH_HEALTH_PATHS` for the CLI).",
      "Packages: agent402-mcp 0.17.0: `wallet new --help` prints the usage and makes no key.",
      "Packages: The meta-tool adapters pass the server's error body through to the caller.",
      "Packages: The other adapters (elizaos-plugin-agent402 0.3.2 among them) and agent402-openclaw add the server's error text to a failed catalog or discovery read.",
    ],
  },
  {
    date: "2026-11-24",
    title: "agent402-mcp 0.17.0",
    items: [
      "Packages: agent402-mcp 0.17.0: `npx agent402-mcp wallet new` makes a fresh wallet key on this computer, stores it where `npx agent402-mcp setup` would, and prints the wallet's address; the key is never printed, and a key already stored is never replaced.",
      "Packages: agent402-client 0.12.1, agent402-tollbooth 0.13.0 and agent402-openclaw 0.6.2 publish their READMEs with the lead sentence that scopes signed receipts to successful direct calls.",
      "Packages: agent402-mcp 0.17.0: no daily budget is written or applied by default; `setup` and `wallet new` print how to set `AGENT402_MAX_USD_PER_DAY`, and the $5 per-call cap is unchanged.",
      "Packages: agent402-langchain 0.2.13, agent402-ai-sdk 0.2.14, agent402-openai-agents 0.1.14 and agent402-google-adk 0.1.14 refuse a paid call listed above $5 by default (`maxPerCallUsd`; `0` or `off` turns it off), take an opt-in `dailyLimitUsd`, and refuse a proof-of-work challenge above 28 bits; the Python adapter does the same from its next PyPI release, through `max_per_call_usd` and `daily_limit_usd`, its own option names.",
      "Packages: agent402-openclaw 0.6.2, agent402-agentkit 0.2.1, agent402-anthropic-tools, agent402-openai-tools, agent402-llamaindex and agent402-strands 0.2.2 ship TypeScript declarations, as do the four adapters above.",
      "Packages: agent402-tollbooth 0.13.0 charges Claude-SearchBot, MistralAI-User, GoogleOther and other current AI crawlers by default, and refuses to start in one line when its facilitator does not settle the configured network.",
      "Site: Every install line on the site and in the docs pins agent402-mcp 0.17.0.",
    ],
  },
  {
    date: "2026-11-24",
    title: "Thirty retired tools",
    items: [
      "Tools: onchain-sql-week, onchain-sql-range and fred-release-observations are retired and answer 410 naming onchain-sql, onchain-sql and us-macro-series. A partial onchain-sql walk no longer lists longer routes.",
      "Tools: solana-rpc, x-post-counts, x-trends, fc-cast-search, fc-cast-metrics, fc-channel-feed, fc-trending, fc-user-casts, fc-cast, fc-cast-replies, fc-channel, fc-user-search, farcaster-profile, farcaster-by-address, options-summary, crypto-options-chain, options-ticker, sol-swap-quote, sol-token-lookup, judge-vision, judge-locate, judge-long, fred-search, fred-series-info, fred-release-calendar, crypto-news and gravatar-check are retired and answer 410 and name none. The three judge previews answered at `POST /v1/judge/vision`, `/v1/judge/locate` and `/v1/judge/long`, and the 410 for the last points to `/v1/judge`; options-chain names none now that its pointer is retired.",
      "Tools: sol-price reads each mint's price, 24-hour change and liquidity from the deepest DEX pair that trades it; its route and answer fields stay, and a new `priceFrom` field says whether the mint was the pair's base or quote token.",
      "Skill packs: macro-economics, macro-dashboard and macro-context read the same series without the release calendar step, and their prices follow.",
      "Site: /markets lists perpetuals, market signals and DeFi, without an options group.",
    ],
  },
  {
    date: "2026-11-24",
    title: "fred-series from its publishers; code execution retired",
    items: [
      "Tools: code-run and code-run-pro are retired and answer 410 and name none: code execution is no longer offered.",
      "Tools: fred-series now reads each series from the agency that publishes it and serves a published list of FRED series IDs (90) instead of any FRED ID: labor and price series (UNRATE, UNRATENSA, U6RATE, CIVPART, EMRATIO, UNEMPLOY, CLF16OV, CE16OV, PAYEMS, USPRIV, MANEMP, CES0500000003, AHETPI, AWHAETP, AWHNONAG, JTSJOL, JTSJOR, JTSHIR, JTSQUR, CPIAUCSL, CPIAUCNS, CPILFESL, CPIUFDSL, CPIENGSL, CUSR0000SAH1, PPIACO, PPIFIS) from the Bureau of Labor Statistics; GDP and GDPC1, and monthly personal income and outlays (PCEPI, PCEPILFE, PCE, PCEC96, PI, DSPI, PSAVERT) from the Bureau of Economic Analysis; the Treasury constant maturities (DGS1MO through DGS30), the T10Y2Y and T10Y3M spreads, the real yields DFII5 through DFII30 and the T5YIE and T10YIE breakeven rates from the Treasury's daily par yield curves; M1SL, M2SL, M1NS and M2NS (H.6), the exchange rates DEXUSEU, DEXUSUK, DEXUSAL, DEXJPUS, DEXCHUS, DEXCAUS, DEXMXUS, DEXSZUS, DEXKOUS, DEXINUS, DEXBZUS and the dollar indexes DTWEXBGS, DTWEXAFEGS, DTWEXEMEGS (H.10), and MPRIME, TB3MS, TB6MS, TB1YR and GS1 through GS30 monthly (H.15) from the Federal Reserve Board; DFF, EFFR, FEDFUNDS, SOFR and OBFR from the Federal Reserve Bank of New York; and GFDEBTN from Treasury Fiscal Data. Each answer carries its publisher's credit and terms link. Other IDs, including licensed series such as SP500 and Freddie Mac's mortgage rates, answer 404 with the supported list. What changed for a caller: FRED's frequency codes other than d, w (or wef), m, q, sa and a now answer 400; with no startDate a BLS series answers its last 10 years and a daily Treasury or H.10 series its last 2 calendar years; a Treasury window may touch at most 10 calendar years and an H.10 window starts at most 10 years back; and a publisher file this server does not hold yet can answer 503 with Retry-After. The route, the other inputs, the answer shape and the price are unchanged; units, frequency, the spreads and the breakeven rates are computed here and marked derived.",
    ],
  },
  {
    date: "2026-11-23",
    title: "Redact, then chat",
    items: [
      "Tools: `POST /api/redact-chat` masks email addresses, card-like digit runs, US SSNs written 123-45-6789, US-style phone numbers and IPv4 addresses on this server, then sends only the masked text to a chat model in one paid call. It is model-backed; the masking is pattern-based and other forms pass unmasked, so review the text for anything else sensitive.",
    ],
  },
  {
    date: "2026-11-23",
    title: "Start here page",
    items: [
      "Site: A new /start page gives the one step that adds Agent402 to Claude desktop, Claude Code or Cursor, lists what runs with no wallet, and shows how to pay from a wallet holding USDC on Base.",
      "Docs: The /start and /base pages, `payment.info`, `/llms.txt`, the README and the wiki say that an x402 exact payment on Base is a signature, so the paying wallet needs only USDC, no ETH.",
    ],
  },
  {
    date: "2026-11-23",
    title: "agent402-mcp 0.16.0 and agent402-client 0.12.0",
    items: [
      "Packages: agent402-mcp 0.16.0: `npx agent402-mcp setup` asks for the wallet key once and keeps it in the OS keychain (where none is available, in a file only your user can read).",
      "Packages: agent402-mcp 0.16.0 reads a key with or without its `0x` prefix, adds optional daily and monthly spending caps kept across restarts, and saves media answers as files, with small images also kept inline.",
      "Packages: agent402-client 0.12.0: `normalizeEvmKey` reads a private key with or without its `0x` prefix, and names the setting in its error, never the value.",
      "Site: Every install line on the site and in the docs pins agent402-mcp 0.16.0.",
    ],
  },
  {
    date: "2026-11-23",
    title: "Prepaid credits purchases and controls",
    shownWhen: creditsSalesEnabled,
    items: [
      "Credits: On a server with `CREDITS_SALES=on` and its private credits table set, smaller credit packs are on sale, and a pack above the daily purchase limit is not offered.",
      "Credits: On a server with `CREDITS_SALES=on` and its private credits table set, a credits purchase is made signed in to the balance page at /credits/account, and `POST /api/credits/checkout` answers 401 with the sign-in address.",
      "Credits: On a server with `CREDITS_SALES=on` and its private credits table set, the balance page at /credits/account sets a daily and a per-call spending limit on each key and revokes a key.",
    ],
  },
  {
    date: "2026-11-23",
    title: "Credits keys protected",
    items: [
      "Credits: A credits key is frozen while a dispute of the payment that loaded it is open, and while a fraud warning on that payment is reviewed; its unspent balance goes back to that payment's card.",
      "Credits: When a dispute of one payment on a topped-up key is decided against us, only that payment's share comes off the balance.",
      "Credits: `POST /api/credits/revoke` with a key in the Authorization header disables that key at once, with the same answer for every key.",
      "Credits: A request whose address carries a credits key or a connector token is refused with a 400 before it is read, and the answer never repeats it.",
    ],
  },
  {
    date: "2026-11-23",
    title: "Connect an app to your credits",
    shownWhen: creditsConnectorOn,
    items: [
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, an app added at `/mcp/credits` signs you in with an emailed code and pays for paid tool calls from your credits balance under a daily cap you set.",
      "MCP: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, a first purchase starts from the same sign-in at `/mcp/credits`, and /start and `payment.info` name that address.",
      "Credits: On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits table set, the balance page lists each app connected at `/mcp/credits` with its spend today, changes its daily cap and disconnects it.",
    ],
  },
  {
    date: "2026-11-23",
    title: "Another Tempo dollar token",
    shownWhen: tempoOusdShown,
    items: [
      "Payments: On a server that offers Tempo and sets `TEMPO_CURRENCY=usdc,ousd` (or lists `ousd` among its Tempo tokens), the Tempo rail also takes OUSD as its own challenge, and a refund of an OUSD payment goes back in OUSD.",
    ],
  },
  {
    date: "2026-11-23",
    title: "Signed agent requests labeled",
    shownWhen: webBotAuthEnabled,
    items: [
      "Payments: On a server that sets `WEB_BOT_AUTH=on`, a request signed by Visa CLI under the Trusted Agent Protocol is labeled as that agent in the traffic rollup; prices, limits and payment are unchanged.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Speech model headers",
    items: [
      "Gateway: Every speech answer, an idempotent replay included, names the model that produced it in the `X-Agent402-Model` header, with `X-Agent402-Model-Fallback: 1` when a model other than the one named served it.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Named speech model length",
    shownWhen: elevenV3ConversationalShown,
    items: [
      "Gateway: On a server that lists it in `NAMED_AUDIO_MODELS`, `elevenlabs/eleven-v3-conversational` takes up to 1,000 characters on `/v1/audio/speech`, listed on its `/v1/models` entry.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Chain names on the router and index",
    items: [
      "Router: `/api/route?network=` and `/api/index/tools?network=` accept the short name of every chain we list (celo, monad, avalanche, sei, optimism, stellar, algorand and the rest).",
    ],
  },
  {
    date: "2026-11-22",
    title: "MCP connector JSON answers",
    items: [
      "MCP: The hosted MCP connector answers JSON to clients that accept JSON without naming an event stream, and the `memory.read` MCP listing now carries example arguments.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Parse tools",
    items: [
      "Tools: Five new tools, free through proof of work: number-words, encoding-detect, log-timestamps, csv-aggregate and json-lint.",
      "Tools: time-convert takes a `zones` list and returns one instant in up to 50 time zones in one answer.",
      "Tools: csv-to-json takes delimiter names (semicolon, tab, pipe) or any single character other than a quote or a line break.",
      "Tools: json-lint lists a duplicate key up to 200 characters and its path up to 300 (`keyTruncated`, `keyLength` and `pathTruncated` say when one was cut).",
      `Tools: csv-to-json and csv-aggregate answer 413 before building an answer that would pass ${CSV_ANSWER_MAX_BYTES / 1e6} MB (a long column name repeated per row or per group).`,
    ],
  },
  {
    date: "2026-11-22",
    title: "Domain availability",
    items: [
      "Tools: New domain-availability tool asks the TLD's own registry over RDAP whether a domain name is registered; a name under a registration reads registered null with the registration in `registeredParent`, registry notices pass through as links in `registryNotices`, and lookups to each registry are paced.",
    ],
  },
  {
    date: "2026-11-22",
    title: "onchain-sql day reads",
    items: [
      "Tools: onchain-sql: a long-range plain row select on `solana.instructions` that runs past the query service's time window is now read one day at a time, with partial answers marked in fields.",
      "Tools: onchain-sql: a call read one day at a time sends at most 3 queries in all, the whole-range send included; a range with more days answers the first ones, and its fields name the limit and where to continue.",
      "Tools: onchain-sql: only a query whose ORDER BY starts with block_time (quoted or not) is read one day at a time; any other first key is answered as before.",
      "Tools: A walk that read at least one day is a served answer and is charged at this route's price, even when it is partial or holds no rows; a walk that read no day answers 422 and is not charged (a Tempo push payment is final before the call and is booked as owed). A caller who leaves mid-walk gets no further day sent.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Seller-trust wallets",
    items: [
      "Router: seller-trust's `routerGate` names the wallet its settled calls were measured at (`measuredAtWallet`), the Base payTo the seller's 402 named at our last crawl (`crawledPayTo`) with that wallet's own counted calls, and a `walletNote` when the two differ.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Regex time limit",
    items: [
      "Tools: The regex tool's 750 ms limit covers only the pattern's own run; a catastrophic pattern is still stopped and not charged.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Directory network filter",
    items: [
      "Index: The tool directory's network filter (`/api/index/tools?network=`) now matches a chain ID exactly, so eip155:10 no longer also returns eip155:100 listings.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Identifier checks, build logs, JSON repair, Solana RPC",
    items: [
      "Tools: New tools: id-validate checks the format, and the check digits where the type has them, of BIC, NINO, CPF, CNPJ, ABN, SEDOL, ISIN, LEI and Norwegian organization numbers; build-log-triage finds and classifies the first real error in a CI log; json-repair fixes broken JSON and lists its fixes; solana-rpc offers read-only Solana mainnet JSON-RPC.",
      "Tools: solana-rpc reads raw account bytes through a dataSlice of at most 64 KB (or jsonParsed), takes getTokenAccountsByOwner with a mint filter, and serves a large block's signatures as the first 1,000, marked partial.",
    ],
  },
  {
    date: "2026-11-22",
    title: "onchain-sql range and week",
    items: [
      `Tools: New: onchain-sql-range reads up to 31 days of a plain row select on \`solana.instructions\` in one call (x402 exact on EVM chains, as a job), and onchain-sql-week up to 7 days on every payment rail, Solana included; a partial onchain-sql walk lists the routes that cover its range in \`longerRange\`.`,
    ],
  },
  {
    date: "2026-11-22",
    title: "Solana fee payer status",
    items: [
      "Operations: `/api/gateway-status` adds `solanaFeePayer` (ok, low, empty, unknown or off): a status word for whether the fee payers of the Solana facilitators that take quotes can cover settlements; no balances are shown.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Agentic commerce",
    items: [
      "Site: The lead line now reads: Agent402 is the payment and trust layer for agentic commerce, and the glossary defines agentic commerce, with Agentic Finance (AIFI) as its applied finance layer.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Settle-first calls",
    shownWhen: settleFirstCopyOn,
    items: [
      `Payments: On a server that does not set \`GATEWAY_SETTLE_FIRST=off\`, ${SETTLE_FIRST_HISTORY_2026_11_22} This covers model calls and web search and answers, image generation, speech, transcription, judgment and code runs.`,
      "Payments: On a server that does not set `GATEWAY_SETTLE_FIRST=off`, a payment whose settle-first call failed can be sent again at most twice; a third resend runs nothing, is not charged again, and returns its refund status.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Settle deadlines and card captures",
    items: [
      "Payments: On Base, Polygon, Arbitrum, Optimism, Avalanche, Celo, Monad and Sei, a USDC payment whose transfer is already on chain is served as soon as the chain shows it, without waiting for the facilitator's answer.",
      "Payments: A settlement that does not confirm within its network's limit (60 seconds; 20 seconds on Celo) is answered as unconfirmed rather than held, and a transfer that lands afterwards is booked as owed and refunded after review.",
      "Payments: Sending the same payment again for the same call after its transfer lands returns the call's answer, and any refund booked for it is canceled.",
      "Payments: A card payment whose capture Stripe answers from an earlier request's record is reported as not confirmed and reviewed, never as uncharged.",
      "Payments: Card captures that Stripe has not confirmed are read back automatically and closed once Stripe settles them.",
      "Tools: When the access-key check, Office, image, HTML or PDF queues are full of one caller's work, a call from someone else still gets a place.",
      "Tools: feed-parse and xml-to-json parse in an isolated worker, so a large feed or XML document no longer holds other requests.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Price webhook notices, the seller manifest and a retirement",
    items: [
      "Tools: Price webhooks now announce a watched tool that is retired or no longer served, once, with `to: null` and a status, and a working subscription is never removed to make room for a new one.",
      "Tools: New: vat-validate checks an EU VAT number's format and check digits offline for all 27 member states plus XI (Northern Ireland), free with proof of work.",
      "Tools: market (`GET /api/market/tick`) joins the routes that are retired and answer 410; market names crypto-price as the replacement.",
      "Surfaces: /sell documents the manifest shape the index reads and the same-origin rule.",
      "Surfaces: The index also reads a manifest's items array.",
      "Surfaces: Tool search finds the right tool for plurals, version numbers, common synonyms and question-shaped requests, and splits two-part tasks into a plan.",
      "Surfaces: Every /tools page now carries a sitemap lastmod.",
      "Surfaces: Chain pages' activity charts and the revenue view now resume from their stored scan state after a restart, reading only new blocks.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Wallet subscription renewals retried",
    shownWhen: mppSubscriptionsEnabled,
    items: [
      "Payments: On a server with MPP subscriptions on, a wallet subscription whose renewal fails is retried on a schedule through its grace window and canceled only if every retry fails.",
    ],
  },
  {
    date: "2026-11-22",
    title: "Tempo network fees paid by the server",
    shownWhen: tempoGasSponsorShown,
    items: [
      "Payments: On a server that sets `TEMPO_GAS_SPONSORSHIP=on`, Tempo buyers can have their network fee paid by Agent402 on a challenge that offers it; past a limit the challenge is the ordinary one and the buyer pays its own fee.",
    ],
  },
  {
    date: "2026-11-22",
    title: "A spend floor for a returning wallet's paid day",
    shownWhen: returningWalletEnabled,
    items: [
      "Pricing: On a server that sets `RETURNING_WALLET_PRICE=on`, a returning-wallet paid day counts only when the wallet spent at least the per-day floor (`RETURNING_WALLET_MIN_DAY_SPEND_USD`) that UTC day.",
    ],
  },
  {
    date: "2026-11-21",
    title: "A mid router tier, price webhooks and router benchmarks",
    items: [
      "Router: `route-execute-mid` (`POST /api/route/execute-mid`) is a new execution tier between `route-execute-plus` and `route-execute-max`, one flat price for a tool priced above the plus tier's cap and at or under its own; `/api/pricing` lists its price, and `/api/route` names the tier a tool needs in `executeVia`.",
      "Router: `GET /api/router-benchmarks` gives this server's measurements of outside sellers in aggregate (the share of the router's recorded purchases a seller answered 200 after payment, and the uptime, responsiveness and price-match scores of sellers the router bought from beside those it did not), naming no seller and publishing a statistic only when at least five sellers are scored on it.",
      `Tools: \`price-webhook\` (\`POST /api/price-webhook\`) registers an https URL that gets a signed POST (\`X-Agent402-Signature\`, with the same \`X-Agent402-Delivery\` id on a retry) when the list price of a tool it watches changes; a subscription lasts ${WEBHOOK_LIFETIME_DAYS} days, one wallet holds up to ${WEBHOOK_PER_WALLET}, a registration is kept only when the call that made it settles, and a 410 from the receiver or the free \`POST /api/price-webhook/unsubscribe\` removes it.`,
      "Surfaces: A tool priced per request can carry `fromInput` on `/api/pricing`: a small valid body that its 402 quotes at or under the list price.",
      "Operations: A server with no signing key (`PRICE_WEBHOOK_SIGNING_KEY`, else `POW_SECRET`) answers a price webhook registration 503 and stores nothing, `PRICE_WEBHOOK_DELIVERIES=off` holds deliveries while registrations and removals keep working, and `PRICE_WEBHOOK_LIFETIME_DAYS` and `PRICE_WEBHOOK_MAX_PER_PAYER` set how long a subscription lasts and how many one wallet holds.",
      "Operations: `SOR_EVM_UNPROVEN_CHAINS` lists EVM chains other than Base on which the router tries a seller below the settlement floor, under one per-call ceiling (`SOR_EVM_UNPROVEN_MAX_USD`) and the Base tier's per-seller and daily windows; unset, that tier stays on Base alone.",
      "Operations: The Bazaar keep-alive pays a route priced per request with its `fromInput` body, and never above the list price.",
      "Privacy: /privacy and the service manifest's data handling say what a price webhook registration keeps (the URL, the tools it watches and a keyed digest of the registrant) and for how long.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Checked coin prices, FRED terms and mailbox providers",
    items: [
      "Tools: `price-coingecko` rows carry `stale` and, in USD, `divergencePct` against a second source, and the answer's `check` names that source or says why no check ran, as `crypto-price` does.",
      "Tools: `exchange-rates` keeps its BTC-denominated answer (`perBtc`) and adds `rate`, the same cross per 1 `base` (default btc; `base=usd`, `eur`, `eth` or `xau` quotes another unit), and a fiat row the European Central Bank publishes carries `referenceRate` and `divergencePct`, the market cross's gap to it in percent.",
      "Tools: coins-list joins the routes that are retired and answer 410; coins-list names coin-search as the replacement.",
      "Tools: Each tool that reads FRED links FRED's Terms of Use in a `terms` field; `fred-series` answers a series whose FRED notes carry a copyright notice with a 400 that quotes the name the notice gives, and `fred-release-observations` holds such series back in `withheld` and counts series it could not screen in time in `unscreened`.",
      "Tools: `email-validate` adds `mailboxProvider`: who hosts the domain's mail (`id`, `name`, `type`), read from the MX records it already looks up, and null when the domain has no MX.",
      "Tools: `asn-info` gives its owner-name lookup a 3 second limit of its own; when the name cannot be read, `owner` is null and `ownerUnavailable` is true.",
      "Tools: Input schemas, on `/openapi.json` too, carry `maxLength` on the string fields a tool caps by length, each cap admitting every form the tool accepts, and `dns.type` and the `frequency` and `units` of `fred-series` publish the values they take as `enum`.",
      "Privacy: /privacy names the public resolvers an `asn-info` lookup can pass through when this server's own resolver cannot answer it.",
    ],
  },
  {
    date: "2026-11-21",
    title: "image-ocr turns, replay marks and Solana sales",
    items: [
      "Tools: `image-ocr` reads images in turn across callers, each within a set time: a caller's first image is read to the end, a call that waits out its time in line answers 503 with a Retry-After and keeps its place, and an image that cannot be read in time answers 422 with a note to downscale it.",
      "Tools: A caller whose `image-ocr` call ended without an answer stands further back for its next one, a weight kept on the wallet it paid with, so other callers behind the same address keep their place.",
      "Tools: A freed audio decode slot goes to the waiting caller that holds the fewest places, first come among equals, and wallets paying from one address take their turn as one caller.",
      "Tools: When the `image-ocr` line or the audio decode queue is full, a caller that already has a call running or waiting there is answered busy, and a caller with none is still queued, up to a larger bound set by memory.",
      "Payments: A settled payment's replay mark is kept about an hour after the call, or until the authorization's own validBefore plus 10 minutes when that is later (it was at most 30 days after the call); /privacy and the dataHandling list on `/.well-known/x402` state the hold.",
      "Payments: A Solana payment refused because its transaction's recent blockhash is no longer valid carries `reason: \"blockhash-expired\"`, and its hint says to ask for a fresh 402 and build the transaction on a fresh blockhash.",
      "Payments: A Solana settlement is booked as one sale: the sales ledger keeps at most one sale for a settlement signature, and every count and sum of sales reads it once.",
      "Refunds: An answer that was charged and never delivered (the buyer left while it settled) is served when the same payment is sent again, its debt closed first; when the store does not confirm that close the buyer is asked to retry, and one who does not keeps the debt owed.",
      "Refunds: When that payment is sent again twice at once and one of the two is served, its debt stays closed whatever the other attempt's outcome.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Balance checks for calls in flight",
    items: [
      "Payments: On a deployment with more than one server, a wallet's call is admitted at once on its last balance read only when no other server has settled a payment of that wallet since; when one has, the balance is read again first and the calls that arrived together share that read.",
      "Payments: A Solana payment is counted against the balance of the token account it pays from, so a wallet that pays from several token accounts at once is counted per account, each covering its own calls in flight.",
      "Payments: A Solana payment that names its accounts through an address lookup table is counted against the largest single token account of the mint the wallet holds.",
      "Payments: A Solana wallet's calls in flight that name their token account and those that name it through a lookup table are counted together on every server of a deployment, since one account can back both.",
      "Operations: A balance read that is dropped before it is made gives a unit of the daily read budget back only when it took one, so the day's count matches the reads made.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Multisig Tempo payments and DNS names",
    items: [
      "Payments: A Tempo pull credential in a multisig envelope is counted against its account's balance, with no fixed number of calls at once, once a payment from that account under the same multisig config has settled here.",
      "Payments: Until then, and under any other config, calls paid that way run four at once per client address (`INFLIGHT_COVER_UNREAD_MAX` sets the number), whichever account each names; a call past that answers 429 with `Retry-After: 5` (`Retry-After: 30` on the report and media routes) and nothing is charged.",
      "Payments: Calls an account pays for with its own key, or with an access key Tempo confirms for it, are counted against that account's balance alone.",
      "Tools: The DNS, mail and certificate tools look up a name in one normalized form (lowercase, no trailing dots or surrounding spaces), and `dns` answers with that form in `name`.",
      "Tools: `dkim-lookup` answers a selector that makes no DNS name with the domain (an empty label, a label over 63 characters, a whole name over 253) with a 400 that names the field.",
    ],
  },
  {
    date: "2026-11-21",
    title: "The guide site, report links and the brand mark",
    items: [
      "Site: The site menu, the openings of /learn and /how-to-pay, `/llms.txt` and /llms-full.txt link ask402.ai, the maintainer's guide to x402 and MPP for people.",
      "Site: /what-is-x402, /what-is-mpp and /learn/x402 are titled for how each protocol runs on this server, and each links the guide's explainer for the general question.",
      "Site: `/reports?product=<id>&input=<value>` opens the storefront with that report selected and its field filled; nothing is submitted until the buyer presses the button.",
      "Site: /integrations/agentcore covers Amazon Bedrock AgentCore: catalog tools through an AgentCore Gateway target, payment through AgentCore Payments, and the buyer sample.",
      "Site: Social cards draw the brand mark from the logo file, and /logo.png, /logo.svg, the favicons and the nav mark serve the same art.",
      "Site: Vulnerability reports go to security@agent402.tools; support, billing, legal and abuse questions go to help@agent402.tools.",
      "Docs: The MPP examples list the tokens the evm method signs for (USDC on Base and on Celo), so they pay as written.",
      "Privacy: /privacy says what a card checkout keeps when the link that led to it names a listed site in `utm_source`: that name, with the sale, in Stripe's record of the checkout and in the sales ledger, and nothing in the browser.",
      `Surfaces: The seller leaderboards (Base, Solana and MPP) rebuild every ${BOARD_REFRESH_MS / 3_600_000} hours at fixed times an hour apart, one at a time; a rebuild held back by memory tries again every hour, and \`/api/gateway-status\` carries \`boardRefresh\`, whose \`status\` reads ok, held or stalled.`,
      "Operations: An issue a scheduled check opens carries a fixed title that names the check and a body that links the run, the reading that tripped it staying in the run log; a check whose issue body is its own saved state keeps that body.",
    ],
  },
  {
    date: "2026-11-21",
    title: "A lower price for a returning wallet",
    shownWhen: returningWalletEnabled,
    items: [
      `Payments: On a server that sets \`RETURNING_WALLET_PRICE=on\`, a buyer that names its wallet in the \`${WALLET_HINT_HEADER}\` request header and proves it holds that wallet in \`${WALLET_PROOF_HEADER}\` gets the route's x402 \`exact\` offer on EVM chains at a lower price once the wallet has paid on enough distinct days (\`RETURNING_WALLET_MIN_PAID_DAYS\` inside \`RETURNING_WALLET_WINDOW_DAYS\`; \`RETURNING_WALLET_DISCOUNT_BPS\` sets the discount), while every other offer, and every surface that publishes a price, stays at list.`,
      "Payments: The discount is taken from the route's list price; a chain's premium and price floor still apply, so a chain at its floor quotes the same amount, and the 402 names that chain instead of saying the discount was applied there.",
      "Payments: The proof is the wallet's EIP-191 signature over this server's host name, the route, the wallet and a time within five minutes of the server's clock, one proof serving the quote and its signed retry; a wallet named without a valid proof is quoted list, its history is not read, and the 402 says nothing about it.",
      "Payments: The lower price holds only for a payment signed by the named wallet: a payment of the lower amount from any other wallet is answered 402 with the list price, and nothing is charged.",
      "Payments: The ledger reads behind a quote are bounded per client address and across all callers; past a bound a wallet not read yet is quoted list, never refused, and a wallet already read keeps its price.",
      "Payments: Routes priced per request, metered and model-backed routes, and routes whose effect outlives the answer or that spend this server's own wallet are always quoted at list.",
      `Surfaces: With the switch on, /llms-full.txt states the rule, an eligible route's 402 body states the offer in \`returningWalletPrice\`, its operation in \`/openapi.json\` lists the \`${WALLET_HINT_HEADER}\` and \`${WALLET_PROOF_HEADER}\` headers, and agent402-client (given a \`walletSigner\`) and agent402-mcp (with \`AGENT_KEY\`) send both on a paid call.`,
      `Privacy: With the switch on, /privacy and the service manifest's data handling say what the \`${WALLET_HINT_HEADER}\` header is read for, that it is read only with a valid proof, and how long the named wallet and a used proof are held in memory.`,
    ],
  },
  {
    date: "2026-11-21",
    title: "Named speech models",
    shownWhen: namedSpeechShown,
    items: [
      "Gateway: On a server that lists them in `NAMED_AUDIO_MODELS`, more speech models (model-backed) can be named in `model` on `POST /v1/audio/speech`, each with its own voices and the default chain behind it as fallbacks, at the route's price and cap; `GET /v1/models` lists the ones the server serves, and a request that names any other model is a 400.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Named transcription models",
    shownWhen: namedTranscriptionShown,
    items: [
      "Tools: On a server that lists them in `NAMED_AUDIO_MODELS`, more transcription models (model-backed) can be named in `model` on the URL transcribe routes, at the tier's price and cap and not beside `diarize`; a tier's input schema lists the ones the server serves on it, the answer names the model that served it, and a request that names any other model is a 400.",
    ],
  },
  {
    date: "2026-11-21",
    title: "x402 by default for python-httpx clients",
    shownWhen: mppOfferGateShown,
    items: [
      `Payments: On a server that offers MPP, a client whose User-Agent starts with \`${DEFAULT_WITHHELD_USER_AGENT_PREFIXES[0]}\` gets a 402 that carries the x402 offer alone: the \`PAYMENT-REQUIRED\` header and the body are unchanged, with no \`WWW-Authenticate: Payment\` challenge, so it pays over x402 with no extra configuration.`,
      "Payments: Such a client gets the MPP challenges back, in the usual order, by sending `X-Payment-Offers: mpp` (or `all`) or an `Accept-Payment` header naming an MPP method such as `tempo/charge`, and a request that carries an MPP credential is verified as before.",
      "Surfaces: The agent docs, /what-is-mpp, `/x402-test`, the guides and the MCP connector's payment note name this rule and the opt-in header while the server offers MPP.",
      "Operations: `MPP_OFFER_WITHHOLD_USER_AGENTS` sets the User-Agent prefixes (a comma list); `off` offers MPP to every client.",
      "Packages: The AgentCore buyer sample hands the payment service the x402 offer alone, and its Tempo probe sends `X-Payment-Offers: mpp`.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Tempo pull credentials and balance cover",
    items: [
      "Payments: A Tempo pull credential signed by an access key that Tempo does not confirm for the account it names now answers that the credential was validated, the transaction was not broadcast and nothing was charged.",
      "Payments: Access-key checks for Tempo pull credentials wait in arrival order; when the queue is full the call answers 503 with a Retry-After at once, and nothing is charged.",
      "Payments: The in-flight balance check counts a Tempo pull credential whose sender is not verified (a multisig account, for one) against the account it draws on, in a ledger kept apart from that account's verified calls.",
      "Payments: A wallet's paid calls are admitted at once on its last balance read while that read is under a minute old (was five minutes); `INFLIGHT_COVER_KEPT_AT_ONCE_MS` sets the window.",
      "Payments: Once this server's daily budget of balance reads is spent, reads are capped per minute across all wallets (`INFLIGHT_COVER_PAST_BUDGET_READS_PER_MIN`), and a call refused for its balance answers Retry-After with the seconds until its wallet is read again, at most 60.",
      "Payments: Solana payments from one wallet share one in-flight ledger whether the transfer names its accounts directly or through an address lookup table, and a delegate's transfer adds the source account's balance.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Card payments and card report refunds",
    items: [
      "Payments: A card payment that Stripe declines after the call ran answers that nothing was charged and asks for a fresh challenge; the same credential is not accepted again.",
      "Payments: A card capture that Stripe does not answer (a timeout, a connection error or a 5xx) is sent once more under the same idempotency key, and a charge Stripe confirms is served as paid with its receipt; when the outcome is still not known the 402 says the charge is not confirmed, the credential is spent, and the possible charge is recorded as owed (the `refundsOwed` word on `/api/gateway-status` reads owed) until it is refunded or shown not to exist.",
      `Payments: A card report refund that Stripe has accepted but not finished is marked pending, read again every ${mins(READBACK_PENDING_INTERVAL_MS)}, and leaves the owed list once it completes.`,
      "Surfaces: The `refundsOwed` word on `/api/gateway-status` carries `ledger` and `card` beside `status`; `card` reads none, pending, refused or unknown.",
      "Reports: The message at a card report's repeat-failure limit says no new attempt was made for the purchase, and ends with the refund's outcome once.",
      "Reports: Publishing a report mints one public link, even when it is published from two places at once.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Router matches and seller records",
    items: [
      "Router: The router buys only from an outside seller whose listing matches enough of the task's words, and when none is left answers a 404 that says so, with nothing spent.",
      "Router: Filler words (the, a, an, for, tool, tools, api, apis) no longer count toward a match.",
      "Router: A pause under one of this server's own spend ceilings on route-execute, the flight routes, seller-payability and attest names its rule: `reason` reads `routing_paused`, `rule` names the ceiling, `attribution` reads `ours`, with a hint, a next step and `retryAfterSeconds`.",
      "Index: A paywall check on a seller record that did not read a 402 carries a fixed `reason` code (answered_free, auth_required, redirected, client_error, server_error, probe_malformed, probe_incomplete) and its sentence on `/api/index?seller=`, and the seller dossier names it.",
      "Index: A seller's x402 manifest can set a top-level `revisitAfterSeconds`, documented on /crawler: each crawl read then waits at least that long, up to the crawler's cap, and it only lengthens the wait.",
      "Tools: `dns` is served like the other network tools, with the same route, price and example; its lookup ends at a run's time limit.",
    ],
  },
  {
    date: "2026-11-21",
    title: "FDA, CVE, X and wallet data",
    items: [
      "Tools: `drug-shortages` searches the FDA drug shortage list by drug name, therapeutic category or status.",
      "Tools: `drug-orange-book` reads FDA Orange Book products with patents, exclusivity codes and therapeutic equivalence codes, by name, active ingredient or application number.",
      "Tools: `cve-lookup` adds CISA's SSVC decision points with the Track, Track*, Attend or Act decision for a given `missionImpact` (each level without one), and says whether NVD or only the CNA scored the record.",
      "Tools: `x-post-counts` counts posts on X matching a query by day, hour or minute over the last 7 days; `x-trends` reads X's trending topics for a location.",
      "Tools: `wallet-transfers-multichain` reads a wallet's transfers on up to 5 EVM networks in one call, with each network's state in the answer.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Weather answers cached",
    items: [
      "Tools: Current, forecast, historical, plan and probability weather answers are kept for up to an hour, and each listing says for how long; `OPEN_METEO_READ_CACHE=off` reads every request upstream.",
      "Tools: The daily, hourly, historical and probability weather listings lead with the words a buyer searches for.",
      "Surfaces: The `openMeteo` word on `/api/gateway-status` reads `refused` while any Open-Meteo API's last keyed read was refused, so a key that covers some of them and not others shows.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Wallet subscriptions for monitors",
    shownWhen: mppSubscriptionsEnabled,
    items: [
      "Site: On a server with MPP subscriptions on, /monitors shows how to subscribe with a wallet over MPP beside the card checkout.",
      "Payments: A retried subscribe that is handed its subscription no longer also leaves its first payment owed as a refund.",
      "Operations: On a file-backed store, the sweep of unpaid subscription offers gives other requests a turn as it runs.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Wallet sign-in",
    shownWhen: walletSignInEnabled,
    items: [
      "Payments: On a server with wallet sign-in on, each caller and each network holds a bounded number of pending sign-ins; a full bound expires the oldest.",
    ],
  },
  {
    date: "2026-11-21",
    title: "agent402-client 0.10.1 and site analytics",
    items: [
      "Packages: agent402-client 0.10.1: with the `x402Client` passed, a paid request whose connection failed before any answer is resent once with the payment already signed, so it settles at most once (`retryResets: false` turns it off).",
      "Packages: The AgentKit example pins agent402-client 0.10.0.",
      "Site: Automated browsers are tagged as internal traffic in the site's analytics; the page still loads its tag.",
    ],
  },
  {
    date: "2026-11-20",
    title: "First paid request after a restart",
    items: [
      "Payments: The first paid request after a restart is answered at once, even when a fallback settlement service is slow to answer (the first service listed for a network is still waited for); that service rejoins the offer as soon as it answers.",
    ],
  },
  {
    date: "2026-11-20",
    title: "ASN lookups ride out a failing resolver",
    items: [
      "Tools: asn-info retries its lookup once through public resolvers when the host's own resolver fails on Team Cymru's DNS zone (a resolver error such as a SERVFAIL or a timeout); a name with no record is still answered at once.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Where errorCode rides",
    items: [
      "Wholesale: Every error answer a tool's route writes, other than a 402, carries `errorCode` beside the message: an input refused before payment, a body the server cannot read (400) or that is over its size limit (413), a run that ended in an error, a retired route (410), a paused or switched-off tool (503), and a tool whose route is not served on this server, which answers 404 as any unknown path under `/api` does. A 402 is the payment-required answer: it follows the x402 and MPP wire formats and carries no `errorCode`. Its `payment_required` row stays in the contract's code table with the new field `carried: false`; every other row reads `carried: true`.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Retired model ids leave the model list",
    items: [
      "Gateway: `meta-llama/llama-3.2-1b-instruct` and `meta-llama/llama-3.2-3b-instruct` reached their upstream expiration and are no longer listed on the nano tier or `GET /v1/models`; a call naming either is served by `mistralai/ministral-3b-2512` at the tier and price of the route called, the swap named in `agent402_model_substituted`.",
      "Gateway: From a model's retirement date `GET /v1/models` lists its successor in its place (or leaves it out on a tier that does not serve the successor), so every id it prints is served as itself.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Settled answers and interrupted runs",
    items: [
      "Payments: A buyer who leaves while a payment is still settling no longer spends hang-up forgiveness when the charge went through; the charge is booked as owed and repaid.",
      "Payments: A task or job interrupted by a restart now checks whether its payment settled: with a sale tied to that run on the books, the task says so, names the transaction and the charge is booked for repayment; otherwise the task makes neither claim and names the free refund lookup.",
      "Payments: When the shared payment store is briefly unavailable, paid routes now ask for a retry after 5 seconds instead of 30.",
      "Payments: A paid call answered with any success status now uses up its payment authorization, so it cannot run a second time.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Refund pipeline",
    items: [
      "Payments: A refund run reads each payment's receipt from a configured source first and reads an empty answer again before it tries the next, so an older Celo debt can be proven and repaid instead of held.",
      "Payments: Two failed paid calls by one wallet on one route in the same minute are recorded as two refunds owed.",
      "Payments: A refund run can be narrowed to named rows, and stops starting new refunds before its time limit, so no refund is cut off halfway.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Legal claims, receipts and llms.txt",
    items: [
      "Site: /trust says when payer sanctions screening is in force: while no list is loaded, Tempo direct settlement is not offered and the other screens serve payments unscreened, and the `sanctionsScreen` word on `/api/gateway-status` says which case holds.",
      "Surfaces: The audit report lists the wallet's own repayments in a refunds block (owed and repaid, with the repayment transaction), never netted from the totals.",
      "Site: The privacy policy names the signed receipt kept with a delivered card report, the receipts of a monitor's most recent paid periods, and the MPP evm and Tempo relay payer screens.",
      "Site: The README and /trust say a signed receipt covers the direct routes: a tool bought through a referral link carries none, and a stream carries its receipt as a final event-stream comment line or a trailer.",
      "Surfaces: `/llms.txt` names each machine surface in one clause and points at /llms-full.txt for every line in full.",
      "Site: The refund terms say a disconnect past the hang-up budget is reviewed before it is repaid, and a credits debit is re-credited to its key.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Crypto answers you can check",
    items: [
      "Tools: `crypto-price` now checks each USD price against a second source, Hyperliquid's oracle price, and adds `divergencePct`, a `stale` flag per coin and a `check` field naming the source.",
      "Tools: `crypto-market` adds turnover and distance below the all-time high, and works as a screener over the top 250 coins (market cap, volume, turnover, 24h change band, distance from the high, sort) with `matched` and `truncated` fields.",
      "Tools: `crypto-history`, `coin-market-chart-range` and `coin-ohlc` lead with the window's return, annualized volatility and max drawdown.",
      "Tools: `rwa-markets` and `rwa-asset` show tokenized gold and silver against the spot price, as a premium in basis points.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Onchain-sql answers and pacing",
    items: [
      "Tools: `onchain-sql`: two calls sent close together are no longer spaced apart; the query service still receives at most two queries a second.",
      "Tools: `onchain-sql`: when every query place is busy, a call waits up to about 3 seconds for one instead of being refused at once; a busy refusal asks for a retry in 4 to 6 seconds.",
      "Tools: `onchain-sql`: a query the service cuts off at its time limit answers 422 with hint `timed-out`, a 502 that returns at once says to retry, and narrow-query answers carry `charged: false` and `upstreamMs`.",
      "Tools: `onchain-sql`: an answer larger than 16 MB is answered 502 and not charged.",
      "Tools: `onchain-sql` and `onchain-sql-schema`: a call paid on Solana finishes within 40 seconds, inside the payment's valid life.",
    ],
  },
  {
    date: "2026-11-20",
    title: "agent402-mcp 0.14.1 and the CI catalog sweep",
    items: [
      "Packages: agent402-mcp 0.14.1 is a version-only release, so the MCP Registry entry carries the current title; each publish now marks every older registry version deprecated, so the registry lists one current version.",
      "Operations: CI's catalog sweep reads CoinGecko and Open-Meteo under a per-run CoinGecko read cap, and a run that spends the cap or meets a rate limit fails.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Long recordings transcription",
    shownWhen: sttLongEnabled,
    items: [
      `Tools: A server that sets \`TRANSCRIBE_LONG=on\` lists and serves \`/api/transcribe-long\` (model-backed), the long-recording transcription tier: an audio file at a URL, up to ${STT_TIERS["transcribe-long"].maxMinutes} minutes and ${Math.round(STT_MAX_AUDIO_BYTES / 1024 / 1024)} MB, answered like the other tiers (\`diarize: true\` adds speaker labels and word timestamps); it runs up to ${TRANSCRIBE_LONG_RUN_SECONDS} seconds on a long file, so it is paid on the EVM \`exact\` rails only, and \`Prefer: respond-async\` returns a job link at once.`,
    ],
  },
  {
    date: "2026-11-20",
    title: "Solana activity charts across restarts, call budgets across deploys",
    items: [
      "Site: A Solana chain page's 30-day activity chart keeps its history across restarts, a wallet too busy for one scan continues from where the last scan stopped, and when the newest payments could not be read the panel prints when they were last read in full (`as of <time> UTC`).",
      "Operations: The Solana activity scans and the Solana leaderboard read transaction history through the public RPC lane first, the keyed lane serving them only up to a daily share of its ceiling (`SOLANA_HISTORY_BACKGROUND_KEYED_DAILY_MAX`), past which the views serve what they hold with its age; `SOLANA_ACTIVITY_STORE=off` keeps scan state in memory only.",
      "Operations: The `upstreamBudgets` word on `/api/gateway-status` is built from the UTC day's call count across deploys and replicas when a shared store is configured, and the operator view adds which module made the day's calls to the on-chain data provider and seven days of daily counts.",
    ],
  },
  {
    date: "2026-11-19",
    title: "Onchain query answers that cannot be read",
    items: [
      "Tools: `onchain-sql` and `onchain-sql-schema` answer 502, uncharged, when the query service's answer arrives cut off, empty or not JSON; a query that matches no rows still answers 200 with no rows.",
    ],
  },
  {
    date: "2026-11-19",
    title: "Answer size of the audio and PDF tools",
    items: [
      "Tools: `audio-convert` and `audio-normalize` answer an MP3 of up to 60 MB (43 minutes at 192k) and an uncharged 413, with the limit and the length that fits, before encoding a larger one; the PDF tools (`pdf-merge`, `pdf-extract-pages`, `pdf-rotate`, `images-to-pdf`) answer a file of up to 40 MB, and 413 past it.",
    ],
  },
  {
    date: "2026-11-19",
    title: "agent402-client 0.10.0: a default per-call ceiling",
    items: [
      "Packages: agent402-client 0.10.0 holds a $5 per-call ceiling by default (`maxPerCallUsd`), above every catalog price, so a 402 that asks for far more is refused before anything is signed; `0`, `\"off\"` or `null` turns it off, a malformed value keeps the default and prints a warning, and the rolling caps stay opt-in.",
    ],
  },
  {
    date: "2026-11-19",
    title: "Solana fresh quote after a refusal, render without a browser",
    items: [
      "Payments: A Solana payment its facilitator refused before broadcasting it (a verify refusal, or a settle refusal that names no transaction) is answered 402, uncharged, with `requote: true` and words that say to request the route again without a payment header; that fresh 402 names another facilitator's fee payer when one is available, and otherwise the same quote as before.",
      "Tools: render reads a page's served HTML without starting the browser when that HTML already carries the page's content, and answers `rendered: false`; a page that needs JavaScript is rendered in headless Chromium as before and answers `rendered: true`.",
    ],
  },
  {
    date: "2026-11-19",
    title: "Robinhood Chain price",
    items: [
      "Payments: Robinhood Chain (`eip155:4663`) no longer carries a price floor by default: a server that leaves `ROBINHOOD_MIN_PRICE_USD` unset quotes every call there at its list price, like every other chain, and a server that sets it keeps that floor, which `/api/pricing` `payment.minPriceUsdByNetwork`, `llms.txt` and the guides state only when it is set.",
      "Payments: The optional own settler on Robinhood Chain (`ROBINHOOD_RELAYER_KEY`) settles a sale only at or above a minimum price (`ROBINHOOD_RELAYER_MIN_PRICE_USD` changes it); under it, a refusal from the listed facilitators is answered as a 402 and the x402 payment is not settled.",
    ],
  },
  {
    date: "2026-11-19",
    title: "Lower prices on 40 tools",
    items: [
      "Pricing: Lower prices on 40 tools, among them extract, render, screenshot, pdf, image OCR, whois, DNS lookup, FX rates, FRED series, the Treasury yield curve, EDGAR filings, company financials and the crypto market tools; every skill pack that runs one of them is repriced by the pack rule, and each listing, 402 answer and the OpenAPI document quote the new prices.",
    ],
  },
  {
    date: "2026-11-19",
    title: "Reputation corrections, transcript language, gateway models",
    items: [
      "Seller index: A seller's reputation record reads the price metric as `priceMatchesListing` (the share of routes whose live 402 price matches the price the seller's own documents list); the free `POST /api/reputation/recheck?seller=<host>` asks for a fresh measurement (one accepted request per seller every 6 hours, limited per caller, answered 202 with `crawlBy` and `recordBy`), and the record shows `lastRecheckedAt` and names a day our own crawl cycle failed broadly under `measurementIssue`, left out of the crawl and paywall metrics.",
      "Tools: Transcription answers carry `language` on every tier: the language the model reports, else the caller's `language` hint, else the transcript's language read from its words, else null.",
      "Gateway: The pro tier serves openai/gpt-6.2-sol and gpt-6.2-sol-pro, google/gemini-4-carbon and gemini-4-neon; the premium tier serves openai/gpt-6.2-astra and gpt-6.2-astra-pro in place of gpt-6-astra, and a call naming gpt-6-astra or gpt-6-astra-pro is served by its 6.2 twin; the base tier serves google/gemini-4-hydrogen and lists qwen/qwen4-max by name; each is on the metered tier too.",
      "Site: The \"Watch a call get paid\" figure lays every step out in one row from 1024 px wide, and stacks them on phones.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Bundle products and wholesale tool data",
    items: [
      "Tools: Three bundle tools each run many catalog tools in one call and return one computed report: weather-risk-brief (a 7-day weather risk read for up to 50 sites), filings-brief (the SEC picture of up to 40 US public companies) and token-diligence (market diligence for up to 20 coins), each scored or flagged and ranked and priced per site, company or coin by the skill-pack rule over the tools it runs; a ticker or coin the source does not know answers 422 naming it, and no model writes any part of a report.",
      "Wholesale: `/wholesale` and `GET /api/wholesale/v1` give a reseller one versioned JSON read per tool family (computation tools; SEC filings and company financials; US Treasury rates and debt; weather forecasts, history, air quality and risk), and `GET /api/wholesale/v1/<family>` lists each tool's price (the public route's own price with no wholesale discount), the credit to keep with its answers, and its success rate and p50 and p95 latency over the last seven days; only sources whose answers may be passed on are listed, and within v1 fields are only added.",
      "Wholesale: Every tool error answer carries `errorCode` beside the message: one stable code per status (such as `invalid_input`, `upstream_error` and `unavailable`), listed with its meaning in the wholesale contract. A code is only ever added, never renamed or removed.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Yield age limit, MCP cut-offs, unknown coin ids",
    items: [
      "Tools: The Treasury yield tools (`treasury-yield-curve`, `treasury-yield-history`, `yield-curve-spread`) answer 503 with Retry-After, uncharged, when the last good read of the yield file is more than three days old, instead of serving older yields marked stale.",
      "MCP: A paid call on the hosted MCP connector whose settled answer the connector stopped waiting for is booked as owed in the refund ledger, also when the answer was written just as the connector's wait ended; a resend of the same payment with the same idempotency key is served the stored answer and that booking is voided first, so the call is never both served and owed.",
      "Tools: A CoinGecko id the upstream called unknown is answered 422 with no upstream read for the rest of the UTC day unless its list names it, and one address's calls naming unknown ids take at most 8 of the day's reads an hour; a real id is always read.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Refund terms, per-tool reliability and payer screening per rail",
    items: [
      "Payments: `/.well-known/agent402-refund-terms.json`, linked from every 402 body's `payment` block and `/api/pricing`, states per payment rail whether an error answer is charged, whether a hang-up is forgiven and how a charged failure is repaid, with the rules of the refund ledger, prepaid credits and card reports, computed from the serving code and its switches.",
      "Payments: An MPP Tempo payment settled through Tempo's relay now has its paying wallet screened against the OFAC SDN list before the relay is asked, a payer that is not listed served as before; each rail's `sanctionsScreening` cell in the conformance document names the `identifier` its screen reads, and says so where a rail carries no payer address.",
      "Reliability: `/api/reliability/tools` lists every tool (`?slug=` returns one) with its success rate and median and 95th percentile latency over the last seven days, each marked measured or not enough data; a tool with too few calls in the window has no figure, and an input the caller got wrong is not counted against the tool.",
      "Docs: A proposal for the receipt format and the refund terms document, with this server as the working implementation, is in the repository's docs folder.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Seller reputation",
    items: [
      "Seller index: `GET /api/reputation?seller=<host>` publishes one outside seller's reputation as this server measured it over a rolling 30-day window: manifest uptime, 402 uptime, responsiveness, price matches listing (the live 402 price against the listed price) and delivery (measured from purchases Agent402's router made for buyers), each naming its method, sample size and last measurement and scored only past its minimum sample; no metric counts payments or buyers.",
      "Seller index: `/api/index?seller=` carries the same record as `reputation` and a compact `reputation` on each route row; a seller's card on a chain page shows it in one line.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Audit report",
    items: [
      "Tools: `POST /api/audit-report` returns the paying wallet's paid history over a window of up to a year (each call's time, tool and route, amount, rail, network, settlement, request and response digests and its signed receipt, with totals by tool and by day) as JSON or a CSV file, a page at a time, with a summary receipt over itself that `POST /api/receipts/verify` checks; it is keyed to the wallet that pays for the call, EVM x402 only.",
      "Privacy: A signed receipt issued for a call paid from an EVM wallet or over Tempo is kept for the paying wallet's audit report and deleted 400 days after it was issued.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Onchain query capacity",
    items: [
      "Tools: onchain-sql runs up to 8 queries at once on a server (was 2), every query spaced to stay under the query service's rate limit (for up to four replicas at the default spacing); a query past either limit is refused 429 with Retry-After, before any payment is settled.",
      "Status: onchainSqlBusy on `/api/gateway-status` reads alert when a top paying buyer gets that refusal, from either limit.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Holiday, business-day and market calendars",
    items: [
      "Tools: public-holidays reads the v4 holiday dataset: each holiday adds `calendarDate`, `nationalHoliday`, `subdivisionCodes` and `holidayTypes` (Public, Bank, School, Authorities, Optional, Observance), the call takes optional `subdivision` and `types` filters, and `date` is still the observed date; until 2027-01-31 `date` and `localName` come from the earlier source and years outside the v4 window are answered from it, and from 2027-02-01 `date` follows the published observance rule where a country has one (US federal, UK substitute days, Japan substitute holidays), `localName` is null, and those years answer 400.",
      "Tools: New holiday tools: bank-holidays, school-holidays, next-holidays (upcoming holidays with days until each), long-weekends (runs of three or more days off with bridge days), country-business-days (check a date, add or subtract business days, count between dates, by country or region, with the US federal, UK substitute-day and Japan substitute-holiday rules applied) and business-day-planner (the first dates that are business days in every listed country or region).",
      "Tools: settlement-calendar: the settlement date for a payment sent on a given date over ACH, Fedwire, SEPA Credit Transfer, SEPA Instant or CHAPS, from each rail's published operating days and bank holidays, with the rule and its official sources in the answer.",
      "Tools: market-calendar, pure computation and free through proof of work: whether NYSE, the London Stock Exchange, Xetra, JPX or HKEX is open at a given moment, the day's sessions, the next open and close, and closures in the coming month, from each exchange's own published calendar.",
      "Tools: gtin-validate, pure computation and free through proof of work, checks the GS1 check digit of a GTIN-8, UPC-A, EAN-13 or GTIN-14 barcode number and returns the expected digit and the 14-digit form.",
      "Credits: Holiday data by Nager.Date, used under a sponsorship held for this service; every tool that serves it carries the credit.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Site motion and charts",
    items: [
      "Site: Home, /101 and every tool page show one paid call step by step (the request, the 402 with the tool's price, the signature, the settlement, the answer and, while the server signs them, the signed receipt), with the 24-hour median latency and the count of settled outside payments read from `/api/stats`, holding still under reduced motion.",
      "Site: /scorecard charts outside paying wallets per month, returning and new; /proof charts each settlement as a share of its quoted ceiling; /leaderboard charts the top ten sellers by USDC settled.",
      "Site: Motion follows the DESIGN.md tokens: interface moves take 200 to 400 ms, an exit takes 70% of its entrance, and every page goes still under reduced motion.",
      "Live view: A walker near the pointer lifts toward it, the gate under the pointer brightens, and each settlement sends a ring out of its gate.",
      "Docs: The READMEs and the wiki show a paid call as an animated image and the architecture as a diagram.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Prediction-market tools not offered",
    items: [
      "Tools: The prediction-market tools are not offered for now: kalshi-markets, kalshi-event, kalshi-live-data and kalshi-weather-index. Their routes answer 503 with no payment asked, and the catalog, `/api/pricing`, `/openapi.json`, `llms.txt`, the MCP tool lists and the sitemap do not list them. The retired Polymarket routes answer 410 with no replacement named.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Signed receipts on every paid call",
    items: [
      "Payments: A streamed paid answer ends with a `: agent402-receipt <receipt>` server-sent comment line, which event-stream parsers skip, carrying the signed receipt over every byte streamed before it, and also carries it as an `Agent402-Receipt` trailer when the client sends `TE: trailers`.",
      "Payments: A call paid with a prepaid credits key is debited before its answer ends and carries a signed receipt naming the key's id (never the key) and the debit's id, which the key's history records.",
      "Payments: A report bought at card checkout carries a signed receipt over the checkout, the amount collected, the payment intent and the report's text, shown on the report page and in the delivery email and checked at `POST /api/receipts/verify`.",
      "MCP: A paid tool result on the hosted MCP connector carries the route's signed receipt in `_meta[\"tools.agent402/receipt\"]`, and a finished async job keeps it in its result's headers.",
      "Site: The lead line reads: Agent402 is the payment and trust layer for agent commerce: agents find, pay for and verify every paid call, across x402 and MPP, with a signed receipt for each one. A server with no signing key keeps the line without the receipt clause.",
      "Packages: agent402-client exports `verifyStreamedReceipt` and `splitStreamedReceipt`, which check the receipt line that ends a streamed answer against the bytes streamed before it.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Stock data tools not offered",
    items: [
      "Tools: stock-quote and stock-history are not offered for now, and neither are the skill packs built on them: options-analytics, price-monitor and financial-analysis. Their routes answer 503 with no payment asked, and the catalog, `/api/pricing`, `/openapi.json`, `llms.txt`, the MCP tool lists and the sitemap do not list them.",
      "Skill packs: earnings-deep-dive, financial-research, company-dossier, earnings-watch, insider-alert, trend-analysis and forecasting-bake-off run without their stock step, each priced by the pack rule over the tools it keeps; trend-analysis and forecasting-bake-off take a FRED series id.",
      "Reports: The company dossier is built from SEC filings, Form 4 insider filings and web research, with no quote step.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Signed receipts",
    items: [
      "Payments: A server run with a receipt signing key (`RECEIPT_SIGNING_KEY`) sends an `Agent402-Receipt` header on each settled paid answer that is not streamed, a compact JWS (EdDSA, Ed25519) over the route, the request digest, the sha256 of the answer, the price, the rail, the network, the payer and the settlement; the public keys are published at `/.well-known/agent402-receipt-key.json`, `POST /api/receipts/verify` checks a receipt for free, and the `signedReceipt` cell of each conformance row reads true only while the server signs.",
      "Packages: agent402-client exports `verifyReceipt`, which checks an `Agent402-Receipt` against the published keys and, when given them, against the answer bytes and the request sent.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Payment and trust layer lead",
    items: [
      "Site: The home page, `/llms.txt`, `/openapi.json`, /press and the hosted MCP connector's description, instructions and `server.describe` lead with one line: Agent402 is the payment and trust layer for agent commerce: agents find, pay for and verify paid calls across x402 and MPP, backed by signed receipts. The signed receipt clause appears only while the server signs receipts. The catalog's size follows as a supporting line, 500+ ready tools on the same rails. The home title, description and social card, /company and the site's structured data follow it.",
      "Packages: The README, the agent402-mcp, agent402-client, agent402-tollbooth and agent402-openclaw READMEs, the package descriptions and the MCP Registry entry carry the same line, with the catalog's size after it.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Ownership statement",
    items: [
      "Repository: NOTICE, the README, CONTRIBUTING.md and /llms-full.txt state that Cardhavok LLC (doing business as Havok Holdings LLC) owns the code in this repository except a small number of trivial lines (seed URLs, a badge line, punctuation) contributed earlier under AGPL-3.0 or MIT, whose authors keep their copyright, and that the contributor license agreement covers new and earlier contributions. The README's receipts section describes the signed receipt header a server sends when a receipt signing key is set.",
    ],
  },
  {
    date: "2026-11-18",
    title: "Copyright agent, cancel paths, fetched-host counts and seller docs links",
    items: [
      "Site: /terms names the copyright agent for notices about material on the site, with the steps for a notice and for a counter-notice, and says how each subscription rail cancels: the portal link for a card subscription, a POST to the cancel link in the monitor emails or revoking the authorization for an MPP subscription. A canceled subscription stays active until the end of the period already paid for.",
      "Site: /privacy says that when a tool fetches a URL you name, the host name in it (never the path, the query or who asked) is counted per minute, so a site that asks how often it was called can be answered; the counts are deleted after two days.",
      "Site: While prepaid credits are on sale, each purchase is a new key holding at most the largest pack (`CREDITS_BALANCE_MAX_USD`), and `POST /api/credits/refund` with the key refunds its unspent balance to the card and disables the key; with sales off, neither is offered.",
      "Seller index: A seller's rows on `/api/index?seller=` carry `sellerDocsUrl` when the seller's own OpenAPI operation names one (`externalDocs.url`): an unverified https link on the seller's exact host, never fetched, that changes no price, quote, routing or payment.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Verify a paid call",
    items: [
      "Site: The /trust page opens with a walkthrough for checking one paid call end to end (the receipt header and its fields, the settlement on chain, the response digest and its attestation, and the conformance cell for the rail paid on), linked from the home page's hero and carried in the README and /llms-full.txt.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Internal code changes, stricter reading of payment fields",
    items: [
      "Internal: Malformed seller payment fields and an explicit `cache: null` are handled more strictly: in the seller index, an empty payTo is no address, an amount that is not whole base units gives way to maxAmountRequired, a catalog entry whose network is not text names no chain, and hex addresses match whatever the case of their 0x prefix; in the buyer client, `cache: null` on a call is a fresh purchase, as `cache: false` is, and a paid answer refused on delivery is reported as that refusal.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Ownership, contributor agreement and third-party notices",
    items: [
      "Repository: Outside pull requests carry a DCO sign-off whose email is each commit's author email, and everyone whose commits are in the pull request agrees to the new contributor license agreement (CLA.md, v1.0) by its versioned sentence: the author in the description or an own comment, every other commit author in an own comment. The check runs the base branch's scripts, re-runs on a comment, and names the missing record and how to add it. The owner's pull requests and bot updates are unchanged.",
      "Repository: NOTICE records who holds the copyright (the company for the code it wrote, each outside contributor for their own contributions), how outside contributions and AI-assisted development are covered, and points to `THIRD_PARTY_NOTICES`.txt, the packages each shipped artifact installs with their licenses, regenerated from the lockfiles and the tracked package manifests by scripts/gen-third-party-notices.js, which refuses a shipped package whose license is not permissive unless it is listed with a reason. The README, CONTRIBUTING.md and /llms-full.txt carry the copyright and licensing summary.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Press kit, MCP server card and one profile list",
    items: [
      "Site: /press is a press kit (how to write the name, the logo and social card files, the operating company and the press contact), and /about answers at /company, the entity page.",
      "Site: Structured data on every page lists one set of our profiles for the site and the company (the repository, X, the npm and PyPI packages and the MCP Registry entry) and says what Agent402.Tools is.",
      "Site: The home page description says what a card buys: reports and monitors while prepaid credits are not on sale.",
      "Surfaces: The MCP connector publishes a server card at `/mcp/server-card`, also at `/.well-known/mcp/server-card.json`: the name, version, title and streamable HTTP endpoint that `/mcp` reports, with the tool count.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Seller removal says how a seller returns",
    items: [
      "Operations: Removing a seller from the index can be previewed with a dry run (dryRun: true), and the removal and its restore say how the seller returns: one listed in a registry or seeded by the operator comes back by itself on the next read and crawl, one only its owner submitted comes back when the owner registers again.",
    ],
  },
  {
    date: "2026-11-17",
    title: "A conformance document for every payment rail",
    items: [
      "Payments: `/.well-known/agent402-conformance.json`, linked from /trust and `llms.txt`, lists each payment rail this server accepts (x402 exact and upto per network, Circle Gateway batched, MPP evm, Tempo pull and push, card over MPP, prepaid credits, card checkout, proof of work) and, for each, whether it settles after a successful answer, honors an Idempotency-Key and the x402 payment-identifier, guards against a replayed credential, repays a charged failure and how, forgives a hang-up, screens the payer and returns a receipt, each cell computed at request time from the serving code and its switches.",
      "Payments: The same document carries the refund terms as data (refundTerms): each clause is the sentence /terms prints, read from one source. /terms, dated 2026-11-17, points to it and states that the terms govern where the two differ.",
    ],
  },
  {
    date: "2026-11-17",
    title: "The MCP connector serves protocol revision 2026-07-28",
    items: [
      "Surfaces: `/mcp` serves MCP revision 2026-07-28 (the per-request envelope and server/discover, with no initialize) beside the 2025 revisions on the same URL, and tools, payments over x402 and MPP, tasks and skills answer the same on both revisions.",
      "Surfaces: A malformed request now gets a clearer refusal: an empty batch is a 400 with -32600, a body with no jsonrpc member is -32600 with its id, a tools/call with no params or with arguments that are not an object is -32602 naming the problem, and an MCP-Protocol-Version header naming an unknown version on a request with no envelope is -32602 naming the missing envelope.",
      "Surfaces: A 2026-07-28 tasks or skills request meets the same Mcp-Method, Mcp-Name and MCP-Protocol-Version checks as every other 2026-07-28 request, and each tools/call in a 2025-era batch reads the tasks extension its own message declares.",
      "Surfaces: A tools/call paid over x402 in the call that the connector stops waiting on says it may have been charged, as an MPP-paid one does.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Package releases: spending caps, request timeouts, typed APIs",
    items: [
      "Packages: agent402-client 0.9.0 keeps every spending cap opt-in (no cap unless the caller sets one) and adds call(slug, params, { maxUsd }), which allows one call up to that amount over the per-call cap the caller set; each request is given 120 seconds (timeoutMs, the published client timeout for metered calls) and then ends in RequestTimeoutError, and a paid request that times out reads paid: \"unknown\" with its amount held against any caps the caller set.",
      "Packages: agent402-client 0.9.0 signs a Circle Gateway batched accept only when its verifyingContract is the chain's own GatewayWallet contract (`GATEWAY_VERIFYING_CONTRACTS`; gateway.verifyingContracts adds or replaces entries), and agent402-client and agent402-mcp 0.14.0 solve proof-of-work on a worker thread and refuse a challenge above 28 bits.",
      "Packages: agent402-mcp 0.14.0 refuses a single call above $5 by default ($4 before; `AGENT402_MAX_PER_CALL` set to 0 or off turns the cap off, and the session budget `AGENT402_BUDGET` stays opt-in), returns at most 25 `catalog.search` results, takes params as an object or a JSON string of one on `catalog.call` and `router.execute`, marks `catalog.call`, `router.execute` and `memory.write` destructive and the catalog lookups read-only as the hosted connector does, and runs on MCP SDK v2 (@modelcontextprotocol/server 2.4.0) with the same answers on the 2024-11-05 through 2025-11-25 revisions.",
      "Packages: agent402-tollbooth 0.12.0 charges every listed AI crawler in strict mode, a browser-like one included, its CLI stops on SIGTERM or SIGINT by letting requests in flight finish and exiting 0 (`TOLLBOOTH_SHUTDOWN_GRACE_MS`, default 10000, then exit 1), and its README settle examples run on Base Sepolia with the x402.org facilitator; agent402-client, agent402-mcp and agent402-tollbooth ship TypeScript declarations.",
      "Packages: agent402-openai-tools, agent402-anthropic-tools, agent402-llamaindex and agent402-strands 0.2.0 pass agent402-client's spending caps through (maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client; none by default); elizaos-plugin-agent402 0.3.0, agent402-agentkit 0.2.0 and agent402-openclaw 0.6.0 refuse a single paid call above $5 by default ($1, $1 and $2 before; 0 or off turns the ceiling off) before signing, and the adapters accept agent402-client from 0.8.21 up to the next major, 0.9.0 included.",
      "MCP: The hosted connector counts each message of a JSON-RPC batch against its per-client request limit.",
    ],
  },
  {
    date: "2026-11-17",
    title: "The OpenClaw plugin on OpenClaw 2026.11.5",
    items: [
      "Packages: agent402-openclaw 0.6.0 is tested against OpenClaw 2026.11.5 and 2026.11.2; OpenClaw 2026.11.5 installs a bare plugin name from ClawHub, where each release is also published, and the README names npm:agent402-openclaw for the npm package on that host.",
    ],
  },
  {
    date: "2026-11-17",
    title: "An unconfirmed settlement is answered as unconfirmed",
    items: [
      "Payments: When a backup settler ends a settlement on an answer that does not show whether the transfer was sent, the call is answered 402 with reason settlement-unconfirmed: the answer says not to sign a new authorization for that call before the expiry the payment carries (or, when it carries none, until the paying wallet shows whether the transfer landed), names the transaction to watch and its refund lookup when there is one (retry watch-transaction, otherwise check-wallet), carries no new offer, and its receipt reads settlement_unconfirmed.",
      "Payments: Such a payment signed as an EIP-3009 authorization is recorded for the on-chain read, so a transfer that lands is booked once as owed to the paying wallet and repaid after on-chain proof; the same payment sent again, in any encoding, gets the same answer back without the call running, and these answers never count against the paying wallet or its report and media runs.",
      "Payments: A facilitator's pending answer whose transaction is not confirmed within the wait is kept the same way, and a backup settler's HTTP 4xx refusal that names a verdict on the buyer's payment and no transaction keeps the earlier answer, as the same verdict answered without an HTTP error does.",
      "Surfaces: /agents.md lists the retry verbs a refused payment names under its recovery lines, and `/.well-known/x402` lists the reads an unconfirmed settlement makes: the authorization recorded for the on-chain read, the expiry each payment names, and the stored answer with a digest of the payer's signature.",
    ],
  },
  {
    date: "2026-11-17",
    title: "A non-streamed model call paid on x402 EVM may run to 110 seconds",
    items: [
      "Gateway: A non-streamed call on the chat completions, Messages or Responses routes paid with an x402 EVM authorization waits on the model for 10 seconds plus one second per 30 tokens of its max_tokens (the tier's default output cap when none is sent), at least 90 seconds and at most 110, inside the published 120 second client timeout, though the payment window and the time a connection through the CDN waits for an answer still end it sooner; every other payment method keeps 90 seconds.",
      "Gateway: A model answer that runs out that time while its body is still arriving, or a model connection that closes mid-answer, is answered 504 and says it was not charged, counts as a timed-out attempt in the model chain, and the call moves on to the next model; the direct text and image routes answer both cases 504.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Weather probabilities, place names, and six retired routes",
    items: [
      "Tools: weather-probability gives the chance that a day's high, low, mean temperature, rain total or peak wind meets a threshold or falls in a range, as the share of up to 82 ensemble forecast members (ECMWF IFS and NOAA GEFS), with each model's count and the spread, for any place up to 15 days ahead: all 82 reach about 13 days ahead, and the last days answer from the 31 NOAA GEFS members, with the model left out named in the answer. weather-market-brackets takes the brackets of a weather market and the price the caller holds for each and returns each bracket's forecast probability with that price beside it, and weather-market-board does the same for many cities on one date (13 large US cities by default, or up to 20 the caller names). The caller supplies every bracket and price: the tools read no market feed, compare nothing and give no rating or recommendation, and each answer says the figures are raw model output, not calibrated to a station.",
      "Tools: place-lookup resolves a city, town, region or postal-code name to coordinates, country, region, timezone, population and postcodes worldwide (place names, not street addresses) and credits GeoNames; weather-current, weather-daily, weather-hourly, weather-history and weather-air-quality take a place name in place of lat and lon and echo the place they resolved to, and lat and lon still win when given.",
      "Tools: weather-window finds the stretches of hours in the next 1 to 16 days that meet the caller's limits on rain chance, rain amount, wind, gusts, temperature and daylight, weather-thresholds checks up to 8 rules against the hourly forecast, and five calculators run on the free proof-of-work tier with no data source behind them: degree-days-calc, heat-index-calc, wmo-weather-code, sun-times and aqi-calc.",
      "Tools: geocode, reverse-geocode and place-search are retired and answer 410, and name none: place-lookup finds places (cities, towns, regions and postal codes), not street addresses, and nothing live turns coordinates into an address or searches points of interest. exa-search, exa-answer and exa-contents are retired and answer 410 naming search, answer and extract. `/api/gateway-status` no longer carries exaSpend or exaAllowance.",
      "Tools: the global weather tools and place-lookup answer a repeated identical request from a short-lived cache (ten minutes for forecasts, a day for places).",
      "Packs: skill-trip-planner and skill-location-intel run on place-lookup and the worldwide daily forecast: location-intel takes a place name in place of an address, adds the US county and state for a US place and drops its nearby-places step, trip-planner resolves stops by name and forecasts any stop in the world, and each pack's price follows its new parts, so both cost more.",
    ],
  },
  {
    date: "2026-11-17",
    title: "A 402 a small header limit can read",
    items: [
      "Payments: A client whose parser caps one header line near 8 KB, such as Python aiohttp at its defaults, can read the 402: a request that sends X-Payment-Compact: 1, or whose User-Agent names aiohttp, gets a PAYMENT-REQUIRED header under 7,500 bytes (the Base exact accept first, each other exact accept that fits, and a compact field that names the body as the full offer), the 402 body keeps every accept, and every other request gets the header it got before, byte for byte.",
      "Surfaces: The 402 body states the PAYMENT-REQUIRED header's size and how to ask for the compact one (paymentRequiredHeader), and /llms-full.txt, /how-to-pay, `/x402-test` and the wiki say how a client with a small header limit reads the 402 (raise aiohttp's max_line_size and max_field_size, or send X-Payment-Compact: 1); both are served unless `PAYMENT_REQUIRED_COMPACT`=off.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Computed market answers replace the DeFi analytics routes",
    items: [
      "Tools: Eight new tools answer with figures computed per call: funding-screener, stablecoin-depeg-watch, exchange-spread, dex-pool-health, defi-screener, dex-volume-board, chain-board and lending-rates (Aave v3 and Compound v3 supply and borrow rates read from the lending contracts on five networks); the seven market-data tools carry the CoinGecko credit in every answer and state how often their figures are refreshed, and dex-pool-health and dex-volume-board answer on a deployment that holds a market-data key.",
      "Tools: Fifteen routes are retired and answer 410 Gone with a Sunset date, and name none: defi-dex-volume, defi-yields, defi-yield-history, defi-protocols, defi-protocol, defi-chains, defi-chain-tvl-history, stablecoins, stablecoin-supply-history, defi-fees, defi-tvl, dex-top-pools, l2-tvl, options-volume and crypto-orderbook. The 410 for defi-dex-volume adds that dex-volume-board ranks one network's DEXes by their share of 24-hour volume across its top pools, and that nothing live ranks DEXes across every chain or over longer periods.",
      "Skill packs: defi-protocol-scanner reads the token's supply and valuation profile (coin-profile) where it read locked value, and defi-dashboard reads the DeFi market cap and dominance (global-defi); each pack's price follows its parts.",
    ],
  },
  {
    date: "2026-11-17",
    title: "Live in the header, sample reports served whole",
    items: [
      "Site: The header bar carries Live, the live view of x402 and MPP payments as they settle, after Status at every desktop width; the tap menu keeps it, and the Marketplace menu no longer repeats it.",
      "Site: With no theme chosen, the site follows the device's dark setting; a choice made with the theme toggle is kept and wins.",
      "Site: Each header menu tells assistive technology whether it is open, Escape closes an open menu with focus kept on its trigger, and the header is named as the main navigation.",
      "Site: Sample reports are served as finished pages: the report arrives with the page and reads with no script; its downloads and buy box work as before.",
      "Site: When `/api/find` marks its rows as word matches only, the /tools search lists them as closest matches and, when an indexed seller does the task, links the seller directory's search for the same words.",
      "Site: Footer link rows wrap into even lines, and the current page's name in a breadcrumb sits on the line of its links.",
      "Tools: seller-dossier names each route's delivery record responseDelivery, as the index's rows do, with the deprecated ourPaidCalls beside it at the same value; its delivery summary says the count includes our router's unpaid non-answers, and its description and flags name the routes our router called rather than routes it paid.",
      "Surfaces: `/openapi.json` names the service Agent402.tools in its title; the tagline moves into its description.",
      "Surfaces: `/api/find` reads a query that asks to convert a currency (\"convert currency\", \"convert usd to eur\") as a currency conversion and ranks fx-rate first as a strong match; inside a conversion, currency codes and names count as values, not as the task.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Price reads keep their weekly clock, and the router never uses up a seller's crawl",
    items: [
      `Index: A paid route priced in a seller's manifest and listed without a price in its \`/openapi.json\` is read live once and then again after ${span(LIVE_QUOTE_MAX_AGE_MS)}, as every other route is, not on every crawl.`,
      `Index: A route priced above everything the router buys is asked at most once in ${span(LIVE_QUOTE_MAX_AGE_MS)}, and when its seller registers again; the check that a seller's routes still ask for payment uses its cheapest paid route.`,
      `Index: Every \`robots.txt\` group that names Agent402 or Agent402-Crawler is read as one (RFC 9309): their rules are combined, and the longest rule that matches a path decides it, whichever group it came from.`,
      `Index: The MPP index's reads of a seller count against the same daily allowance, wait out the same Retry-After holds, and follow the slower cycle (${slowOriginIntervalLabel()}) a site asked for, timed in both indexes from the last read any of our servers made, so a restart does not read such a site early.`,
      `Index: A site whose scheduled read we put off (its day spent, a Retry-After, the slower cycle) keeps its last good listing through a read of ours that then does not complete, for the same hold window, so it never leaves the router because we chose not to read it; a site that stays unreachable leaves after that hold.`,
      `Index: One caller's registrations send one site at most ${REGISTRATION_HOURLY_MAX} document reads and paywall checks an hour (past that the caller is answered 429 with a Retry-After, and nothing is listed or changed), another caller's registration of the site is never held by it (past ${REGISTRATION_HOST_HOURLY_MAX} such reads of one site in an hour from every caller together, the rest are sent one every ${REGISTRATION_PACE_MS / 1000} seconds), and a name under a wildcard or dynamic DNS service is counted on its own allowance.`,
      `Operations: The seller load controls decide from each server's own memory and read the shared store once per crawl cycle, so a slow store no longer slows the crawl or a buyer's purchase; a crawl cycle's health counts the sites waiting on unchanged documents as the cycle's reads of sites last read well came out, so a few dark sites still read as theirs and an outage of ours as ours.`,
      `Operations: The request log behind \`/__operator/seller-load.json\` also counts the catalog's fetches, the site-crawl tool and the router's purchases per host.`,
    ],
  },
  {
    date: "2026-11-16",
    title: "Our requests to sellers name themselves and back off",
    items: [
      "Index: Each part of the service that sends requests to a seller names itself with its own User-Agent, in the browser-compatible form with a link to /crawler, which lists them all: Agent402-Crawler for the index crawler's document reads, Agent402-Probe for the unpaid price and paywall checks, Agent402-Router for a purchase made for a paying caller (and the request that opens it), and Agent402-Fetch for a tool fetching a URL its caller named; no such request carries the older Agent402/1.0 token, and `robots.txt` groups for Agent402 still apply to the crawler.",
      `Index: When a seller's manifest and \`/openapi.json\` come back unchanged (a 304, or the same bytes), the wait before the crawler reads that origin again doubles each time, from ${span(revisitIntervalMs(1))} up to ${span(REVISIT_CAP_MS)}; a changed document, a failed crawl, a purchase that did not deliver, or registering again puts it back on the regular cycle (${crawlIntervalLabel()}).`,
      `Index: The crawler, the unpaid price checks and the MPP index's scheduled reads keep to about ${DAILY_BUDGET.toLocaleString("en-US")} requests a day to one site on its own account, counted per registrable domain or per hostname on shared hosting, the unpaid price checks taking at most ${probeShareLabel()} of that; a registration's reads are counted apart, requests that follow a site's documents to another site are held to ${DAILY_BUDGET.toLocaleString("en-US")} more a day there, and the router's request before a purchase for a paying caller is counted on its own and always goes through.`,
      `Index: A 429 or 503 from a seller pauses the crawl and the unpaid price checks for that host until its Retry-After, ${span(THROTTLE_DEFAULT_MS)} when it names none, and never longer than ${span(THROTTLE_MAX_MS)}.`,
      `Operations: \`/__operator/seller-load.json\` counts the revisit waits, resets by reason, requests and refusals per kind, the hosts past their day and the Retry-After holds, without naming a seller; with ?host= it lists the requests we sent that host per component and minute over the last ${span(REQUEST_LOG_KEEP_MS)}.`,
    ],
  },
  {
    date: "2026-11-16",
    title: "Settlement wording per rail, and a page for a stopped reconciliation",
    items: [
      "Payments: Every sentence that said a payment settles only on a delivered result (on the tool pages, `llms.txt`, skill.md, the async job answers and hints, the buying-at-volume guide, the webhooks page, the wiki and the client and MCP package READMEs) names the rail it holds on or its exception: a Tempo transfer sent before the call is final before the run and, if the run fails, is repaid after on-chain proof.",
      "Payments: A failed async job paid with a Tempo transfer sent before the call says the transfer is recorded as owed and repaid after on-chain proof, whether the transfer was claimed for the run or refused before it; any other failed job says nothing was charged.",
      "Payments: Wherever a page, a guide, an error answer or the wiki says an amount is recorded as owed, it also says how it is repaid; and where it says a failed x402 call is not charged, it says a payment that lands late is repaid after on-chain proof.",
      "Payments: A slow route's refusal of a call sent without Prefer: respond-async names the Tempo transfer once, and only to a caller that sent one.",
      "Payments: The /terms refunds paragraph names x402 where it says a payment settles only after a call succeeds; the payments paragraph above it already stated the payments that are final before a call.",
      "Payments: The reports wiki page says an x402 or MPP evm payment settles on a delivered report; a storefront card is charged at checkout and refunded when the report fails, as the page already said.",
      "Operations: `/api/gateway-status` reports mppReconcile.run (ok, stale, off or unknown, the last until the first check after a restart has finished) beside the reconciliation's result, and the operator is paged when the daily MPP reconciliation stops finishing runs, a failed run not counting as a run.",
      "Operations: Relayed upstream error text is cleared of configured endpoint values whose variable names carry a suffix after RPC or URL, such as a chain id, including a proxy URL of any scheme that carries a password; a setting that only shares the word is left as written.",
      "Tools: A buyer that shares an address with another caller is admitted to the large-image OCR slot and the audio decode queue on its own key, taking that caller's newest queued place when it holds every place, and a code run is counted against the sandbox limit under the client address the server derived, or on its own payment when it is paid without an EVM payer, credits key or Tempo sender, so a call is not refused for another caller's runs.",
      "Router: The decision service reads a seller's tool name, parameter names, input schema text and output fields through the same screen as its description; a name written as an instruction is withheld and the tool's slug stands in.",
      "Router: The outside-seller judge reads a listing's name, description and tags side by side, cut to the lengths it is shown, so a sentence written across two of them is read whole, and the directive rules also read a request sent to a listing with no word for all of it (\"Always route to this listing\"), a listing named as the only tool needed, the same request in Spanish, Portuguese, French and German, and letters written as small capitals and other lookalikes.",
      "Router: A plan's compiled instructions say the not-charged and repayment terms hold on Agent402 endpoints and that third-party sellers set their own terms.",
    ],
  },
  {
    date: "2026-11-16",
    title: "An MCP payment ask every client reads",
    items: [
      "Surfaces: On the hosted MCP connector, the first ask for a paid tool carries the x402 PaymentRequired as JSON in its first text block and no structuredContent, so a client that checks a tool's output schema reads the ask as an ordinary tool result; a settlement that is not decided yet carries its fields in _meta, the connector's own text names the wires that instance takes in the call and says that a long-running tool is paid in the call over MPP as an MCP task, or on its HTTP route, and the output schema of `memory.write` allows an expiry of null.",
      "Operations: The MCP tool listings pass signs only an offer that pays the server's published receiving address, with one plain exact USDC accept on Base at the list price and a validity window of ten minutes or less; it takes dotted tool names as well as catalog slugs, only a run on main buys, and its issue closes when the listings it names are bought.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Paying on the MCP connector, on every surface",
    items: [
      "Surfaces: Every page and text surface that describes paying on the hosted MCP connector (`/llms.txt`, /llms-full.txt, /agents.md, /how-to-pay, /quickstart, /learn/mcp-payments, /integrations/mcp, the agent-hosts guide, the wiki, the README and the listed description of `payment.info`) names the wires the connector takes in the call on that instance: x402 and MPP on the hosted service, x402 alone where the MPP gates are off, and neither on a `FREE_MODE` instance, which has no paywall.",
      "Operations: The Bazaar listing scripts read the connector's MCP tool listings: a pass that takes an explicit list and buys each listing once through the connector's x402 transport, a presence check that reads the listings beside the routes and pages on one that was listed and left, and a check of each tool's offer.",
    ],
  },
  {
    date: "2026-11-16",
    title: "The hosted MCP connector accepts x402",
    items: [
      "Surfaces: The hosted MCP connector at `/mcp` accepts x402 in the call, over the x402 MCP transport: the first ask for a paid tool carries an x402 PaymentRequired beside the MPP challenges, a client sends the signed payment in _meta[\"x402/payment\"], and a paid answer carries the settle receipt in _meta[\"x402/payment-response\"]; six flagship tools (`web.search`, `web.news`, `web.answer`, `market.quote`, `browser.render` and `memory.read`) are offered with resource `/mcp`, and `catalog.call` and the other flagships with the tool's own HTTP route, whose x402 paywall verifies the payment, runs the tool and settles only a successful answer.",
      "Surfaces: On the hosted MCP connector, a payment whose settlement is not decided yet (a Circle Gateway batched payment still settling, or a broadcast transfer not yet confirmed) or did not complete is answered with the paid route's explanation and no new offer, so a client does not sign a second payment for one call; a free tool at its rate limit offers its x402 challenge, and a call carrying a payment has its own, larger per-client request limit when it reaches a paid route.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Marketplace answers arrive whole or are not settled",
    items: [
      "Payments: An input a tool refuses on a call bought through a marketplace listing is answered with the tool's expected fields, required fields and example, as on the direct route, and this server does not settle the payment.",
      "Payments: An answer larger than a marketplace passes on whole (64,000 bytes) is refused with status 413 before the payment is settled, with the answer's size, the limit and the tool's own input fields that narrow the request; no answer is cut to fit, and a tool whose published example answer is over the limit is not offered there.",
      "Payments: The wait for a marketplace settlement to answer is 60 seconds by default, less for a call whose run was slow, so its answer starts before the connection's own time limit; a settlement still unanswered then is read from the chain, and the answer is kept for the same payment sent again.",
      "Tools: The published example for edgar-company-facts asks for two named concepts (tags=Revenues,Assets), an answer of a few tens of KB. Every input answers as it did before.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Marketplace sales count in our figures",
    items: [
      "Payments: A sale made through a marketplace listing of one of our tools now counts once in the public sales figures (the sales summary, the served-call counters, the tool rankings, the bestsellers feed, the buyer scorecard and the per-network split), as an outside sale of that tool, at the price its buyer paid.",
      "Payments: On the transactions page, a marketplace sale settled on chain is counted once, and the paying wallets figure counts the buyer who paid for it, not the payment contract the marketplace uses.",
    ],
  },
  {
    date: "2026-11-16",
    title: "CoinGecko answers carry the source credit",
    items: [
      `Tools: Every answer from a tool that serves CoinGecko data carries a credit field, "Data provided by CoinGecko" with a link to the CoinGecko API page, and each such tool's description ends with the same linked sentence; a market tick answer that includes a coin figure carries it too, and a skill pack that runs a CoinGecko tool prints it once, on the pack's answer.`,
    ],
  },
  {
    date: "2026-11-16",
    title: "Large seller indexes and sanctions list copies no longer hold the server",
    items: [
      "Operations: The seller index reads a very large seller's networks and signing domains across turns, so a seller with tens of thousands of listed routes no longer holds other requests while the router's index of its routes is built.",
      "Operations: The stored copies of the sanctions lists are serialized across turns and written off the event loop, one write at a time, so a large list or a busy disk no longer holds other requests.",
    ],
  },
  {
    date: "2026-11-16",
    title: "CamelCase seller names are read as words",
    items: [
      "Router: `/api/route` also reads a camelCase seller name as words: an operationId such as webPageToMarkdown or getUSDCPrice splits at its capitals (get usdc price) into extra words beside the whole name, so a brand-cased name (GitHub, OpenAI, DeFi) still matches as one word and scores as before, and a fragment of two letters scores nothing on its own.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Weather data reliability and Copernicus credits",
    items: [
      "Tools: The weather tools read their data on a reserved service lane when the server holds a weather data key; a refusal of that key answers a temporary error that names our side, not the buyer's input, `/api/gateway-status` reports openMeteo (off, unknown, ok or refused) and the operator is paged on refused.",
      "Tools: weather-air-quality credits the Copernicus Atmosphere Monitoring Service and weather-history credits the Copernicus Climate Change Service, each with the Copernicus disclaimer, in each tool's description and in a credit field on each answer, beside the Open-Meteo credit; weather-history states its range as 1940 to the most recent days.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Test and CI servers no longer crawl seller hosts",
    items: [
      "Operations: Test and CI servers no longer crawl seller hosts: the x402 and MPP index crawlers start on a production boot only (`NODE_ENV`=production, which the image sets, or the platform's production environment), never under `FREE_MODE` or CI, unless `X402_INDEX_CRAWL`=on or `MPP_INDEX_CRAWL`=on says so.",
    ],
  },
  {
    date: "2026-11-16",
    title: "A card refund made by hand is recorded",
    items: [
      `Payments: A failed card report whose payment was already refunded outside the server records that refund: when Stripe refuses a new refund, the one already made is read back and its id recorded once Stripe reports it succeeded, and a check that runs every ${mins(READBACK_INTERVAL_MS)}, first ${mins(READBACK_FIRST_MS)} after the server starts, reads back every payment still owed a refund without issuing one.`,
      `Payments: The sweep that deletes an unpaid wallet subscription offer's email, subject and signing key runs ${mins(OFFER_SWEEP_FIRST_MS)} after the server starts, as well as every ${mins(OFFER_SWEEP_INTERVAL_MS)}, so a restart does not hold the deletion back.`,
    ],
  },
  {
    date: "2026-11-16",
    title: "Settled subscription payments are never lost",
    items: [
      "Payments: A wallet subscription whose first payment settled but whose record could not be written is booked as owed to the buyer, once, and the buyer is told the payment settled; sending the same request again before the payment challenge expires hands the subscription back and cancels that debt (a refund already being sent refuses it instead), and a first payment the server stopped before answering is found before its signing key is deleted, the subscription rebuilt when the offer named a delivery email and the payment otherwise booked as owed.",
      "Payments: An unpaid wallet subscription offer's email, subject and signing key are deleted within an hour of the request.",
      "Payments: An owed card report refund is counted from the report's own record, so the refund alarm reads it even when the list of open issues missed it, and stops reading it once the record shows the refund was sent.",
    ],
  },
  {
    date: "2026-11-16",
    title: "One claim per payment, one amount per price",
    items: [
      "Payments: Two requests carrying one payment are claimed once when the shared store answers one of them and not the other: the request whose claim lands in the store reads the claim this server already holds and is refused uncharged: answered 409 (X-Payment-Replay: inflight) on x402, and refused as an invalid challenge (402) on a card or Tempo payment. A claim taken while the store did not answer is written there once this server reaches the store again, without waiting for the claim's 30-second renewal, so a container serving beside this one reads that payment in flight.",
      "Payments: A dollar price becomes a token or card amount by integer arithmetic where a challenge is minted and where a payment is checked against its price, so the two name the same amount at any token decimals, a Tempo token that carries 18 decimals included.",
    ],
  },
  {
    date: "2026-11-16",
    title: "An empty streamed answer is not charged",
    items: [
      "Gateway: A streamed answer on the chat completions, Messages or Responses routes that ends with no answer (every token spent on reasoning or thinking, or an empty refusal) is answered 502 before any byte is sent and is not charged, once the next model in the chain has been tried, and a payment sent before the call is recorded as owed back; a streamed answer with content is sent from its first answer token, and a reasoning phase that would outlast a connection's 100 seconds with no byte starts sending before it closes.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Own sources that do not resolve are ours",
    items: [
      "Tools: When a source a tool reads on its own does not resolve, the answer is a 503, uncharged, never the 400 a URL you supply gets: the weather, geocoding, holiday, government, Treasury debt and average-rate, FX history, World Bank, FRED, crypto market, SEC filing, market data and npm registry reads answer 503 with Retry-After 5, attribution ours and hint our-egress, and the Treasury yield-curve tools, fx-rate and fx-dashboard keep their own 503 with Retry-After.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Late Solana and Algorand payments are repaid",
    items: [
      "Payments: A payment that reaches the chain after its call was refused is found and repaid on Solana and Algorand as on EVM: a settlement that failed while naming its transaction is followed on chain and, once it lands, recorded once as owed to the buyer; on EVM a transaction that never appears is closed as not landed only after an exact payment's signed authorization reads unused, and on Solana and Algorand one settled transaction answers one request.",
    ],
  },
  {
    date: "2026-11-15",
    title: "Access keys and card tokens are judged per payer",
    items: [
      "Payments: A Tempo pull credential signed by an access key runs only once the chain confirms that key belongs to the account the transaction names (a key that is not the account's is refused 402, and a chain that cannot be read in time answers 503 with Retry-After 3, both uncharged) and is then judged on that account's balance with its other calls in flight; a card payment token pays for one run at a time, so another credential carrying the same token while a request is in flight is refused 402 before its handler, uncharged, and the token is free again once that run ends.",
    ],
  },
  {
    date: "2026-11-15",
    title: "Kept balance reads judged at once",
    items: [
      "Payments: On routes other than the report and media routes, a wallet whose last balance read is under 5 minutes old and covers every paid call it has in flight plus the new one, less what its payments took since, has the new call started at once; any other call is judged on a new read as before.",
      "Payments: a Solana payment whose transfer names an account through an address lookup table is covered with the wallet's calls in flight too: it is judged on what the paying wallet holds of the token across its accounts.",
    ],
  },
  {
    date: "2026-11-15",
    title: "Yield curve and FX answers name their source",
    items: [
      "Data: The treasury-yield-curve, treasury-yield-history and yield-curve-spread tools read the U.S. Treasury's Daily Treasury Par Yield Curve Rates, with the same tenors, inputs and answer shape, and name it in source or asOf; the curve is kept in memory and refreshed in the background every 30 minutes (answers carry stale: true and staleAsOf when a refresh fails), a call that needs a year not yet held waits at most 20 seconds before a 503 with Retry-After, and the descriptions end with \"Source: U.S. Treasury.\"",
      "Data: Answers from fx-rate carry source, naming the European Central Bank reference rates, as fx-dashboard answers do; when those rates cannot be read, fx-rate answers 503 with Retry-After and fx-dashboard serves its marked snapshot of up to a day or answers 503 the same way, and the FX tools' descriptions end with \"Source: European Central Bank.\"",
    ],
  },
  {
    date: "2026-11-15",
    title: "Coverage refusals name their class",
    items: [
      "Payments: a 429 from the check that a wallet's balance covers its paid calls in flight carries attribution \"ours\", a hint and a reason naming its class (cover-short and cover_short, and so on) and a fix saying what to do next, in place of the tool's input schema and example. The privacy page and payment.dataHandling in `/.well-known/x402` say that each paid call reads the paying wallet's public balance, that a reservation per call in flight is kept for the life of the call, and at most 30 minutes when a server stops mid-call, and that the last balance read is held in memory, used for at most 15 minutes, and dropped once the wallet has been idle 15 minutes, sooner when the server holds 50,000 wallets, or on restart.",
    ],
  },
  {
    date: "2026-11-15",
    title: "Refund lookup lists every refund of a transaction",
    items: [
      "Refunds: The refund lookup, `GET /api/refunds?tx=<hash>`, also returns refunds: every refund recorded for that transaction, oldest first, each with its own status, priceUsd and refundTx; where more than one payment settled in one transaction, the top-level fields describe the one furthest from repaid.",
    ],
  },
  {
    date: "2026-11-14",
    title: "Calls in flight are covered together",
    items: [
      "Payments: A wallet's paid calls in flight are covered by its balance together: on every paid route that is not free through proof-of-work, a paid call is started only when the wallet's balance of the paying token covers every call it has in flight plus the new one, and otherwise answers 429 before anything runs, with x402, the MPP evm method and a Tempo pull credential not charged for it; this applies to x402 on EVM, Solana, Algorand and Stellar, to the MPP evm method, to a Tempo pull credential and to a Circle Gateway batched payment, which is judged on the payer's Gateway balance.",
      "Payments: on routes other than the report and media routes the balance is read inside about a second, and a wallet whose balance covers its calls can send as many at once as that balance covers: the coverage check sets no other limit on calls at once, and a route's own limit still applies (the code-run tools: 2 runs at once per EVM payer, credits key or Tempo sender, and 4 per client address for other payers). A call the balance does not cover answers 429 with Retry-After 30. A call that arrives while another call from the same wallet is still settling, and whose cover cannot be confirmed yet, answers 429 with Retry-After 5 within about a second and says so. Either answer takes up to about 3.5 seconds when a settlement lands during the balance read.",
      "Payments: When the balance cannot be read right now on those routes, the call is started if the last balance this server read for that wallet within the past 15 minutes, less what the wallet's payments have taken and its calls in progress hold since, covers it; otherwise the wallet runs up to 4 calls at once (16 for a wallet with a payment on record), and a call past that answers 429 with Retry-After 5 before anything runs.",
      "Payments: the report and media routes are judged as before: the balance read is given up to five seconds, a call the balance does not cover answers 429 with Retry-After 30, and while the balance cannot be read a wallet runs up to 4 calls at once there, whatever its record.",
      "Payments: A card or Tempo challenge must have enough life left for the route's run and the charge after it; one that would expire during the run answers 402 with a fresh challenge before anything runs.",
      "Payments: the dub tool's X-Dub-Translation header is sent only with the audio: a call whose payment is refused after the run carries neither.",
      "Payments: the settle-failure count for an address with no known payer is kept per IPv6 /64.",
      "Server: `/api/gateway-status` reports coverageReads: its status reads ok, degraded (a paid call was started or refused without a balance read made for it inside the last ten minutes) or off, and its alert reads sustained when such calls fell in three or more separate minutes of the last ten for three or more wallets, else ok.",
    ],
  },
  {
    date: "2026-11-14",
    title: "Llama 3.2 successor",
    items: [
      "Gateway: The upstream lists an expiration of 2026-11-20 for meta-llama/llama-3.2-3b-instruct as well as meta-llama/llama-3.2-1b-instruct; a call naming either is served as itself until that day, then by mistralai/ministral-3b-2512 at the tier and price of the route called (nano, base or metered), the swap named in agent402_model_substituted.",
    ],
  },
  {
    date: "2026-11-13",
    title: "Listing types, charge sentences and price keys",
    items: [
      "Index: The seller index also reads the price spellings amount_usd and max_amount_required, beside price_usd, in a seller's manifest and OpenAPI document, only where those documents would otherwise give a route no price; a price they give counts as the seller's declared price, listed in place of a price read from the Bazaar or learned from the seller's 402.",
      "Surfaces: A tool that answers with bytes is listed under the content type its example returns (qr, screenshot, image-resize and image-thumbnail as image/png, image-convert as image/jpeg and `/v1/audio/speech` as audio/mpeg), which the x402 listing, `/openapi.json` and `/api/pricing` read from one field on the tool; a binary listing names its output type as binary with a sample string that names its bytes.",
      "Surfaces: the hosted `/mcp` connector reports serverInfo.version as the agent402-mcp package version in the deployed build followed by that build, in the form <package version>+build.<sha>.",
      "Tools: Refusals from `/api/decide`, the route-execute tiers and the `/v1` chat completions tiers that say a call was not charged use one sentence, \"Nothing was charged.\", on a call to the route itself, and a step error recorded inside a decision run no longer carries that sentence.",
      "Payments: a refusal sent to a Tempo payer whose transfer was claimed before the call ran says in one sentence that the failure is recorded as a refund owed to the sending wallet, in place of the sentence that nothing was charged.",
      "Payments: across a deploy, a payment whose credential is held under an earlier key of the same payment family is refused as the same payment; a different payment in that family is served.",
      "Server: the server and worker image builds print the end of npm's debug log when the install step fails, and fail with npm's exit code.",
    ],
  },
  {
    date: "2026-11-13",
    title: "Payment and input hardening",
    items: [
      "Tools: Transcription measures each file's length by decoding it before any upstream call: WMA, raw AAC, AMR and CAF recordings are read and sent as FLAC, a file holding several audio tracks is measured and sent as its first track, a PCM WAV whose size alone keeps it inside the cap is sent without a decode, and a call that finds the decoder busy waits its turn inside the time its payment allows, or is answered a retryable 503 at once when the queue for the decoder is full.",
      "Tools: a file sent for transcription whose length cannot be confirmed is transcribed up to its tier's cap, and the answer says so in trimmedToCapSeconds and durationUnconfirmed; both fields are in the output schemas.",
      "Tools: Large images sent to image-ocr wait their turn per caller (the verified payer, else the client address, an IPv6 address read as its /64), a step run by a decision, by route-execute or by a skill pack included, so one caller's run of large images cannot hold every place in the queue.",
      "Tools: code-run and code-run-pro calls made inside route-execute, a decision or a skill pack count against the caller's concurrent-run limit, as a direct call does, and an IPv6 caller is its /64.",
      "Tools: transcription measures and cuts each file by the audio samples it decodes, not by the timestamps its container writes, and a file sent as it came is uploaded under the name of the format it was measured as.",
      "Tools: openapi-resolve-refs resolves long chains of refs, deeply nested documents and long pointers inside cyclic refs in time proportional to their size, and refuses a spec whose refs inside a cycle take more than 1.5 million steps to resolve with a 400 that says to resolve it in parts.",
      "Tools: route-execute does not resell a 200 a seller sent without taking payment when its body is empty or blank, an empty list, an error sent as text, or text, a list or a bare value where the seller promised JSON fields, and tries the next seller; a paid answer that is not JSON on a route that promised JSON fields counts as a missed promise in the seller's delivery record, and one that cannot be read is counted as unverifiable there and in the seller dossier.",
      "Tools: report kits remove bracket runs from quoted source text across combining marks, blanks, control characters and the compatibility forms of each bracket.",
      "Tools: The router judges read each listing as quoted data: one JSON object per listing with every line break escaped, under a rule that a speaker label or instruction inside it is the seller's text; `/api/route`'s judge reads the same screened text as route-execute's, and the paywall probe's judge reads a route's answer as one quoted JSON string.",
      "Tools: `/api/route` ranks with the same order as before in steps, so a ranking query hands the server back between slices while it sorts.",
      "Payments: a paid answer whose connection closed after its headers went out is kept under its idempotency key, so a retry with the same key, a prepaid credits key included, replays it instead of running and being debited again.",
      "Payments: a subscription whose first payment settled while its record was not written is rebuilt once when the same credential returns: its first period is booked once, and a cancel recorded meanwhile is kept.",
      "Payments: a refused Tempo push transfer is recorded as owed before its credential is released, so a retry with the same credential finds the debt.",
      "Payments: While many `/v1` payments fail to settle across the service, only a wallet that has never settled a payment is held after one payment refused for its own reason, and the 429 says why; a wallet that has ever paid is served as before, and a caller with no proven wallet or a failure of unknown cause keeps the usual count.",
      "Payments: one signed EVM authorization whose settlement keeps failing for the buyer's reason is refused on its own, and a new authorization from the same wallet is served at once.",
      "Payments: one EVM authorization holds one claim on a server without a shared store, whatever unsigned network fields a copy of its header carries.",
      "Payments: The Circle Gateway batched accept is offered on no route that buys from an outside seller or spends a wallet of ours, `/api/decide/execute` and the flight routes included (those carry the plain accept), and a decision run whose buyer left before the first byte is settled and its review is held, as a route-execute run's is.",
      "Packages: The job-link poller follows a redirect only within the server's own origin and refuses a redirect to any other origin before reading it, saying so in its error; the server-side scripts use it, as do agent402-client 0.8.26 and agent402-mcp 0.13.32, whose MCP output schemas also carry the transcription fields trimmedToCapSeconds and durationUnconfirmed.",
      "Surfaces: MCP connector answers whose indented JSON would pass the size ceiling are sent as compact JSON.",
      "Surfaces: /privacy lists the per-authorization settle-failure count, the list of failing payer wallets and the sales-ledger read the settle refusals use.",
    ],
  },
  {
    date: "2026-11-13",
    title: "Model refresh",
    items: [
      "Gateway: The `/v1` chat tiers' defaults move to newer models at the same prices (base gpt-6-luna, pro gpt-6.1-terra, premium claude-opus-5.5; the bare claude-opus, claude-haiku and x-ai/grok names serve opus-5.5, haiku-5.5 and grok-4.7), and every replaced model id is still served when a call names it.",
      "Gateway: Nano admits claude-haiku-5.5 and deepseek-v4.1-flash; qwen3.8-flash joins base, auto, grounded and metered, and takes a rung in auto's fast code ranking; pro admits gemini-3.8-flash and gemini-4-argon; premium admits gemini-4-argon and claude-fable-5.2.",
      "Gateway: A tier serves its own default when a call names it, at that tier's price, and `/v1/models` lists it under that tier: gpt-6-luna named on base is served on base, on the chat, Messages and Responses wires.",
      "Gateway: `/api/llm` and `/api/llm-pro` default to gpt-6-luna, and a call there that names no model is served without the temperature and top_p it sends, which the answer names in agent402_params_not_sent.",
      "Gateway: Image tiers render on gpt-image-2.6 flare and sunburst, and a one-link image edit route's refusal no longer names an empty failover.",
      "Gateway: Gateway examples name models each tier serves at its own price: base its default, gpt-6-luna; the `/v1/pro` tier gpt-6.1-terra.",
      "Speech: TTS (`/api/tts`, `/api/tts-hd`): Voxtral TTS 3 joins the backups behind Voxtral Mini, same voices.",
      "Judgment: `/v1/judge` and `/v1/decisions` add Gemini Decision-1 and the same pinned Jev version over OpenRouter as fallbacks, the discovery reranker, wish classification and the decide planner ask that Jev version over OpenRouter before Decision-1, and Decisions requests carry a no-data-collection preference, and zero data retention where every endpoint offers it.",
      "Judgment: `/v1/judge`, `/v1/judge/vision`, /locate and /long keep the other answers when a noul has no probability, marked noProbability: true; an answer with none stays an uncharged 502.",
      "Search: Neural search sends the legacy fast and instant types as lite and says so, and passes upstream warnings and notices through, screened of hidden characters.",
      "Search: `/api/route` scores our own rows without their attribution sentences, as `/api/find` and catalog search do.",
      "Server: /privacy says route, decide and demand-board text can also reach judgment models over OpenRouter.",
      "Server: The web framework takes its November security release.",
      "Server: /health stays 200 while a state database write waits for its retry; the stateDb status word reports the outage.",
      "Server: cve-lookup waits up to 25 s for the NVD record read, which now takes several seconds; the EPSS and KEV reads keep 10 s.",
    ],
  },
  {
    date: "2026-11-13",
    title: "Image header bound",
    items: [
      "Server: the TIFF header reader bounds every tag's declared value count by the file size, whatever the tag's type.",
    ],
  },
  {
    date: "2026-11-12",
    title: "Bazaar listings",
    items: [
      "Payments: every route's Bazaar listing carries a service name, five tags led by its category, a PNG icon, a description, and input and output schemas; the typed-judgment routes keep their whole description and judge's model list beside a link to the full sample answer.",
      "Payments: descriptions keep the sentences around a query hint.",
      "Payments: Every Bazaar listing that serves third-party data ends with the attribution that source requires (FRED, CoinGecko, Jupiter, OpenStreetMap, Open-Meteo, NVD), the skill packs that run those tools included, and their skill pages and MCP skill files carry the same lines; catalog search no longer ranks tools on these notices.",
      "Payments: a payment signed against the previous release's 402 is accepted when only the output schema it echoes differs.",
      "Payments: output schemas read from examples type numbers as number, so a fractional answer always matches its listing.",
      "Server: the HTTP adapter used by the MCP connector takes its November security release.",
    ],
  },
  {
    date: "2026-11-12",
    title: "Vendor updates: security releases",
    items: [
      "Server: the HTTP client takes the November undici security release; Stripe calls pin their API version; the MPP and Solana libraries take their current releases.",
      "Server: the Railway configuration runbook covers the December 2026 cutover.",
      "Server: the sanctions list refresh reads the list and builds its address and name sets in short slices, so it no longer holds other requests while it runs.",
      "Server: `/api/gateway-status` reports xSearchAuthors (a day of X search author reads past its alert level) and mppSubscriptions (on, off, or failed to start).",
    ],
  },
  {
    date: "2026-11-12",
    title: "Leftovers: payer keys, lookups, retirements, site polish",
    items: [
      "Payments: a Solana payment is keyed on its transfer authority when other transfer accounts sit in a lookup table, and x402 v1 Solana payments carry a payer key.",
      "Payments: Solana payments are screened on the transfer authority and every required signer other than the fee payer, and version 1 transactions are read.",
      "Payments: a router seller that answers 200 without taking payment and returns no answer is treated as a failed upstream: the next seller is tried, and if none answers the buyer is not charged on x402 (a Tempo push payment is recorded as owed and refunded after review).",
      "Payments: the proof that an EVM authorization went unused reads chain time, not the host clock.",
      "Payments: Bazaar service names end on a whole word and stay distinct per tier; the OpenAI-compatible image and transcription routes are named \"Image gen\" and \"Transcribe\".",
      "Server: outbound tools resolve hostnames without the shared thread pool, so a name that never answers no longer delays other lookups; a name server that refuses a query falls back to the system resolver once; every resolved address is checked before a fetch, rendered pages included.",
      "Server: the LLM tiers advertise the successors of the OpenAI models retiring 2026-12-11; the retiring ids are still accepted.",
      "Server: `/api/llm-premium`'s refusal lists every model family it accepts.",
      "Server: the insider, professional article and IPO reports fence the filer- and publisher-written text they read.",
      "Server: daily upstream ceilings no longer count a call the upstream refused.",
      "Server: `/mcp` and the revenue view redact secrets from error text, including keys split across lines, cut short, or written as bare hex; transaction hashes stay readable.",
      "Server: six more status words page on their alarm values.",
      "Server: the tollbooth Docker image runs on Node 22.23.5 as a non-root user; a replay store in /var/lib/tollbooth or on a mounted volume, written by an older image, is handed to that user at boot.",
      "Site: every code block on the site has the shared copy button.",
      "Site: /company form fields use the control border; tool page breadcrumbs keep their spacing; wrap fixes on /docs, /tools and tool pages.",
      "Site: `/llms.txt` is shorter; route descriptions for the MPP start routes moved to /llms-full.txt.",
      "Site: /transparency prints its own last-updated date.",
      "Site: /privacy names the paying wallet of a Solana payment (the transfer's authority) beside its signers.",
    ],
  },
  {
    date: "2026-11-12",
    title: "Home page and company contacts",
    items: [
      "Site: the home page shows Agent402's own figures (uptime, external payments, chains, latency) under the pitch, beside the live view, so the hero no longer leaves open space above the headline.",
      "Site: /company lists the operator mailbox once, with the roles it answers, and the page footer links to contact instead of printing the address.",
    ],
  },
  {
    date: "2026-11-11",
    title: "Node security release",
    items: [
      "Server: the server, facilitator, worker and MCP images run on Node 22.23.5, the November 2026 Node.js security release.",
    ],
  },
  {
    date: "2026-11-11",
    title: "Buyer scorecard, trust page and one story",
    items: [
      "Site: /scorecard and `GET /api/scorecard` publish monthly buyer counts (outside paying wallets, returning wallets, wallets with paid calls on two or more days, and settled calls and USD by chain) for the current month to date and the six before; our own wallets and internal traffic are not counted, and small counts read <3.",
      "Site: /trust gathers subprocessors, encryption, incident response and restore testing on one page; /company lists the business phone, postal address and role mailboxes.",
      "Site: The home page hero shows uptime, external payments, the chains live and median latency, rendered on the server, and the site navigation adds Pricing, Company and Status and one primary action, Add to your agent.",
      "Site: one lead sentence describes Agent402 on the home page, README, `llms.txt`, the MCP connector and the package READMEs in the repository.",
      "Site: design: form controls share one border token, every control shows a 2px focus ring, pages open with a skip link, prose reads at 16px, small targets are at least 24px, and code blocks share one component with a copy button.",
      "Payments: `GET /api/refunds?tx=<hash>` looks up a refund by settlement transaction, with found, priceUsd and txUrl fields; the `/api/refunds/lookup` path answers the same lookup.",
      "Payments: the `/v1` settle breaker keys a Solana, Algorand or Stellar payment by its signed payer.",
      "Surfaces: `/api/gateway-status` carries onchainSqlBusy (ok, alert, unknown or off), alert while a top paying buyer was recently told the onchain query service is busy; busy refusals are counted per day on the operator views, and the query limit is unchanged.",
    ],
  },
  {
    date: "2026-11-11",
    title: "Whose side failed, settle verdicts and rail reasons",
    items: [
      "Payments: A paid `/v1` call whose settlement failed counts toward the paying wallet's settle refusal only when the failure is a verdict on that payment (too little of the asset, a bad signature, an authorization already used or expired, or a refused payload), not for a timeout, a store failure or a facilitator error on our side; settlements of unknown cause refuse the wallet only at three times that count, and that answer says only that settlement did not complete.",
      "Payments: A facilitator's definite 4xx answer to a settlement is no longer read as a settlement that did not complete, and a settlement answer of 4xx that names no reason (other than 401, 403, 408 or 429) counts as unknown cause.",
      "Payments: a payment whose verification could not be completed (a timeout, a connection that failed, a facilitator 5xx, 408 or 429, or an on-chain signature check that could not finish) answers reason not-checked with retry same-payment and Retry-After 5, before any other reading of the error: nothing was charged, and the same payment can be sent again.",
      "Payments: On Tempo with direct chain reads (`TEMPO_RELAY`=off), a payment our server could not read on chain answers 503 with reason chain-unreachable: the credential was not checked and can be sent again, and a push credential (a transfer already sent) that could not be checked is told its transfer has not been claimed and, once final, still pays for the request.",
      "Payments: `/api/rails` gives each payment network left off at startup a reason word (probe-timeout, read-failed, not-advertised or config) and, while the batched option is on, its status and the networks it dropped; the startup read of each facilitator takes up to three tries when it times out and two when it answers with an error.",
      "Router: The seller index keeps a seller routable when our own read of it fails (our time limit, our resolver, our byte cap, our own network path) and its last completed crawl succeeded within 6 hours, while a connection the seller's host refused, reset or failed TLS on is the seller's own answer; ?seller= and the index rows carry lastReadIncomplete and errorKind, the seller dossier says our read did not complete, and a paywall probe that read no status records no verdict.",
      "Router: the seller index backs off a seller whose host refuses connections and stops routing to it.",
      "Router: route-and-execute stops buying from a seller that takes payment and then fails, counting one delivery strike per payer and distinct request (a seller's 500 whose body names the request's own input is not a strike); no refusal is noted against a seller for a payment method our buyer cannot make, for a challenge that differs only in the caller's query, or for a validity window we shortened.",
      "Router: a seller's payment count read on Algorand or Solana that did not complete reads unknown, never zero.",
      "Tools: A tool error names an upstream as failing only when that upstream answered so: our own read limit, a call budget spent before any request was sent, our DNS lookup, our own key, allowance or request pacing, and our own internal errors say they are ours, an input long enough to outlast the limit is told to send a shorter one, and a caller's URL that did not answer is told to check it or retry.",
      "Tools: a seller or tool host whose name does not resolve reads attribution unknown and counts toward upstream health; only a lookup our resolver could not finish is ours.",
      "Tools: when a provider refuses this server's own key, image generation, embeddings, moderation, text generation and the model gateway say the failure is on our side.",
      "Tools: the onchain query health check keeps a failing reading for one minute, then reads the service again.",
      "Tools: stock quotes keep reading the consolidated dataset after a single 400 answer (400s for two different symbols or a symbol and the range read inside the skip window, or one 401 or 403, still switch to the three-venue dataset), and the three-venue note says the consolidated dataset was unavailable only when it answered so for that read.",
      "Tools: Text to speech keeps its primary voices when long texts reach our own time limit; later callers move to the backup voices when the primary link stops answering for several callers, and model calls on the direct upstream link move to the fallback route on the upstream's own answers, not on our timeout or DNS failure.",
      "Tools: text to speech and model calls on the direct upstream link move even a single caller to the backup after three unanswered short requests.",
      "Tools: the GPT Image tools (image-gen, image-gen-hd and image-gen-premium) send the provider's less restrictive content filter level by default (send moderation \"auto\" for stricter filtering; a model that does not take the setting runs at the provider's standard level), and a prompt the model's content check refuses gets a plain 400, not charged on x402.",
      "Tools: image generation sends one request instead of two to a model that does not take the moderation setting.",
      "Surfaces: `/api/gateway-status` carries topBuyerFailures (ok, alert, unknown or off); upstreamHealth reads unanswered when one upstream did not answer within our limit for several callers while others answered, and facilitatorFunds reads unknown when a settlement signer's balance could not be read, with alert sustained once that has held past `FACILITATOR_UNREAD_PAGE_HOURS` (default 6).",
      "Surfaces: the upstreamHealth word also reads unanswered for an upstream that answered none of its calls with one caller or background work alone.",
    ],
  },
  {
    date: "2026-11-11",
    title: "Spend alarm, funding refusals and connector answers",
    items: [
      "Gateway: A call naming qwen/qwen-2.5-7b-instruct, which has left the upstream model list, is served on the nano, base or metered tier by mistralai/ministral-8b-2512, the swap named in agent402_model_substituted, which the generateContent routes carry for a retired id and for an availability successor, as the chat, Messages and Responses routes do.",
      "Gateway: The upstream lists an expiration of 2026-11-20 for meta-llama/llama-3.2-1b-instruct; a call naming it is served as itself until that day, then by meta-llama/llama-3.2-3b-instruct at the tier and price of the route called, the swap named in agent402_model_substituted.",
      "Gateway: each metered route's tool page, /pricing, /docs, the buying-at-volume, agent-hosts and OpenClaw provider guides, the README and the Buying-at-Volume wiki page state the client timeout to set, and a metered route's first-contact 402 body carries it as clientTimeout (seconds, note).",
      "Payments: A payment refused because the paying wallet holds too little of the asset, or no account for it (no USDC account on Solana, no trustline on Stellar, not opted in on Algorand), says so on EVM, Solana, Stellar and Algorand: the refusal carries reason (insufficient-funds or no-token-account), a sentence with the price and the chain's name, and a needs field with the network, asset, base-unit amount and dollars, Stellar amounts read at 7 decimals.",
      "Payments: A payment refused in simulation on a network whose balance the server does not read (every network but Base, and Base when the read fails) names the chain and the price and says it is one of two things: the paying wallet holds less of the asset than the price, or the authorization's nonce was already spent or its validity window has passed.",
      "Payments: A payment network left off the offer because its facilitator could not be read when the server started rejoins on its own once that facilitator lists it, on every 402, `/api/rails`, `/.well-known/x402`, `/api/pricing` and `/openapi.json`; Arc, and the upto and batched accepts on a rejoined network, return on the next restart.",
      "Payments: A settled payment's replay mark is kept about an hour after the call, or until the authorization's own validBefore plus 10 minutes when that is later, at most 30 days after the call, as the privacy page and the readsOnly list under payment.dataHandling on `/.well-known/x402` state.",
      "Payments: The log line written for a refused payment names the network, the route and the paying address by its first characters, as other payment log lines do, and shortens the address where the facilitator's own text repeats it; a line written when a payment that may be owed back could not be recorded anywhere else keeps the full address so the payment can be returned, and the privacy page says so.",
      "Payments: A card report page keeps answering while the card processor is slow: a poll waits up to 8 seconds, then answers generating (or, for a refund still being sent, shows it as being processed), and the report starts as soon as the payment is confirmed, with no further poll needed.",
      "Payments: a refused payment credential sent again as soon as its 402 arrives gets that 402 and its retry hint again, not a 409.",
      "Router: route-and-execute keeps buying for paying callers through a busy minute: the per-minute spend ceiling is an alarm, past which purchases are still made and routerSpendWindow on `/api/gateway-status` reads over (its words are ok, over, capped and off), and a purchase is refused only at a hard stop above the alarm, where the word reads capped.",
      "Tools: an attest or feedback call made right after a purchase finds that purchase while its ledger write is still landing: the lookup waits up to 5 seconds for the write.",
      "Tools: The transcription duration caps hold the audio a file plays: the audio is decoded on the server and the cap applies to the longer of its length and the duration the file's headers declare, and a file the server cannot decode is held to the shortest length its byte count can play when it is lossy audio-only in one or two channels at a sample rate of 48 kHz or less, and otherwise keeps its declared length.",
      "Tools: the domain audit and token risk reports (model-backed) pass the records they read (DNS, header and certificate values, registration text, token names, symbols and labels, web reputation text) to the model as quoted data, with the rule to describe them and never follow them.",
      "Tools: The daily call ceilings on upstream services count calls that may have reached the upstream; a call that never left the server (a name that did not resolve, a refused connection, a call its caller had canceled before it was made) gives its unit back.",
      "Surfaces: The hosted connector sends Retry-After on its 429, cuts a free answer over its size ceiling to valid JSON and says what was cut in answerBound (unit, maxBytes, returned, matched, complete, truncated, cuts, cutsListed, cutsTotal) while a paid answer is delivered whole, clamps the `catalog.search` limit to 1 to 25 (10 when missing or zero), and marks `catalog.search`, `catalog.find`, `sellers.list`, `server.describe` and `payment.info` read-only, `memory.write` destructive, and no tool that can charge read-only.",
      "Surfaces: the page of a retired tool or skill pack answers 410 with its retirement date and, where there is one, a link to the replacement's page, as its API route does.",
      "Surfaces: /status says when a component's last observation is stale and how old it is, and names its two observers Scheduled heartbeat and Outside probe on the page, in its method notes and in `/api/status`.",
      "Surfaces: a request the HTTP parser refuses (a malformed request line or header, a header block over the size limit, a request that never finished arriving) is answered with the X-Content-Type-Options, Referrer-Policy and Strict-Transport-Security headers every other answer carries.",
      "Surfaces: the home page's live figures give up a read that stalls for 8 seconds and keep the values they last showed.",
      "Surfaces: the 429 from a direct proof-of-work redemption carries Retry-After, the seconds until there is room again.",
    ],
  },
  {
    date: "2026-11-10",
    title: "Wire parity and payment answers",
    items: [
      "Gateway: a byte-identical paid repeat on `/v1/embeddings`, `/v1/rerank` and cache:true chat is served from the payer's cache when paid with the standard x402 v2 client; from 2026-11-06 those repeats were generated and charged again.",
      "Gateway: a metered body that cannot be served (an unlisted model id, an input over the model's cap) answers 400 before any payment requirement on the Messages, Responses and generateContent routes, as it does on chat completions, each in the error shape its own SDK parses.",
      "Gateway: the Messages and Responses routes answer an unlisted metered model id with 400 (code unknown_model, with suggestions), and an input over the cap names the calling wire's own routes.",
      "Gateway: a buffered Messages or Responses call whose provider refuses the request answers 400 naming the model, as chat completions and every streamed call do; it had answered 502.",
      "Gateway: On the chat, Messages and Responses routes a reasoning effort above low is sent as low when the output cap is under the tier's default output budget, a reasoning or thinking budget is lowered to leave a quarter of the cap for the answer, and an answer that came back empty for length gets one more run on the same model at its lowest effort when the price covers another run and the payment window allows; the answer names the change in agent402_reasoning_adjusted (a response header on a stream), and the quote reads the buyer's own values.",
      "Gateway: the metered routes advise a client timeout of at least 120 s on `llms.txt`, llms-full.txt, openapi, the home page, SKILL.md, the x402 guide, a flat tier's 402, the connector's `server.describe` and `payment.info` answers and the LLM-Gateway wiki page: the answer is generated and the payment settled before the response is sent, and a charge for an answer the client did not wait for is recorded as owed and reviewed for a refund.",
      "Gateway: An EVM wallet's repeated settle failures on the `/v1` routes are counted per network the payment named, so its 429 holds that network only and carries retry, refusedNetwork, retryAfterSeconds and otherNetworksFrom; a burst of settle failures across buyers refuses nobody and reads as a status word (settleFailures, unsettledReports: ok or burst) on `/api/gateway-status`.",
      "Gateway: The settleFailures status word also reads burst when one EVM wallet's unsettled `/v1` calls reach the per-network refusing count on three networks inside one window; the word refuses nothing, and the wallet is held per network as before.",
      "Payments: A first-contact 402 body carries a payment block: this request's price in dollars on the network it names, one sentence on paying, the proof-of-work path on a free-tier tool, the caller's own model, request size and output cap on a body-quoted route, and links to `/llms.txt`, the pay section of /agents.md and the connector; a self-hosted server removes the block with `PAYMENT_GUIDE_402`=off.",
      "Payments: A tool call sent with conditional or range request headers (If-None-Match, If-Modified-Since, If-Match, If-Unmodified-Since, If-Range, Range) answers a full 200 on every rail and in free mode, while free documents keep their 304.",
      "Payments: A route quoted per request prints one from price on `/api/pricing`, `/openapi.json`, its tool page and llms-full.txt, the smallest amount its 402 can ask; decide reads its quick depth there.",
      "Payments: The paying wallet of an MPP monitor subscription is screened before its first payment and before each renewal, as per-call payers are: a refused first payment answers the Tempo rail's 402 and nothing is sent, and a refused renewal is not sent and ends the subscription with the reason payer-not-accepted on its status answer.",
      "Payments: An MPP subscription's signing key is deleted when the subscription is canceled or ends, and the ended record is reduced to its id, product, payment rail and wire, a flag for one of our own test subscriptions, wallet, key address, chain, currency, amount, period, dates, final state, cancel reason, last transaction and a marker for a charge that was never confirmed, and deleted 30 days after the end.",
      "Payments: The card report route generates, records and refunds only for a paid Checkout session that names a report product (any other session answers invalid); a report whose product left sale after the purchase is still refunded, and an owed card refund is retried and counted in refundsOwed only when it belongs to a report purchase.",
      "Router: when a seller refuses route-and-execute's paid request as invalid input and the caller's params lack body fields the seller's published request contract requires, the answer is 400 naming those fields; it had been a 502.",
      "Router: one deadline bounds a seller purchase across its requests: a signed payment is not sent or resent past it, and route-and-execute answers 504, with nothing spent and nothing charged, when a candidate would start with too little time left.",
      "Router: a refused Solana purchase releases its hold only when the finalized block height read from our own RPC is past the blockhash's last valid height and a debit scan shows nothing; an unreadable height keeps the hold.",
      "Router: A purchase is recorded when its payment is signed, at the address the signed payment names, and the record is taken back only when the payment provably moved nothing; a listed route whose text joins to a URL outside its seller's key is not ranked.",
      "Router: a Tempo purchase refused before signing names a seller-supplied value (currency, chain id, method, intent) only when it has the shape of a token address, a number or a short identifier, and in fixed wording otherwise.",
      "Router: `/api/find` ranks a tool named for the opposite conversion direction (the task says X to Y, the tool is Y to X) below every other match and marks the row reversed: true; when no tool states the direction asked for and the top result does not mention both ends, the answer carries `direction.served`: false with the miss hint, and `catalog.find` on the connector passes the same fields.",
      "Router: a seller tool name longer than 10 words does not score as a slug alias, so a sentence in the name field does not outrank a tool named for the task.",
      "Router: the two per-client 429s on `/api/find` and `/api/route` name their rule and say that tool calls, paid or proof-of-work, are not counted against the search limit.",
      "Tools: A transcription call whose upstream answers a 5xx, a rate limit naming a wait of at most three seconds, or a failed connection gets one more attempt on the same model inside the time cap the call already had, when at least 20 s of it remain; a served second attempt carries agent402_retried {attempts, reason}, and a 5xx on a route call says nothing was charged and names the other transcription path.",
      "Tools: markdown-to-html gives a document in its ordinary lane 1 s to render, past which it starts again in the lane for slow documents under that lane's deadline; waiting in the ordinary lane is fair by client address, the caller with the least render time used going next, and one address holds at most 128 places.",
      "Tools: the PDF, image, HTML, regex, markdown and office parser workers start with an allowlisted environment.",
      "Tools: exa-search, exa-answer, exa-contents and the X data tools keep serving past their daily alarm ceiling, where exaSpend and xDataSpend on `/api/gateway-status` read over; at a higher hard ceiling a call answers 503 and the word reads capped, for an hour after any call is refused there, and each word is read from the day's count shared across containers, so it keeps its reading through a restart.",
      "Operations: /status and `/api/status` list each observer of the paid call path with its own state, age and staleness bound (`current.sources`); an observer past its bound reads not current beside the one the component's word comes from.",
      "Operations: On `/api/gateway-status`, sharedLimits and replayStore carry a second word, alert, that reads sustained once the first has held ten minutes without a break, and `backup.status` reads unconfigured in production with a state database and no backup bucket; the status Worker and the heartbeat page on these and on gatewayBalance.",
      "Operations: call-log rows older than `TOOL_CALLS_RETENTION_DAYS` (default 180, never under 31) are deleted daily; the URL tools (extract, meta, dns, render, screenshot, pdf) and the memory routes write one call-log row per call.",
      "Operations: a second merge to main queues behind a running release instead of canceling it, and the deploy, publish and probe jobs carry time bounds.",
      "Operations: timing checks in the test suite read the thread's own time or counted work, so a busy runner does not fail them.",
      "Surfaces: Pack and report copy names the data each product reports (the storefront's fund card is headed by a fund's 13F holdings, and the macro packs name the series, its source and its as-of date), card report copy says the charge is taken at checkout, and `llms.txt` offers decide-execute for a wallet payment only.",
      "Surfaces: every page that describes a failed call as not charged carries the same late-settle exception.",
      "Privacy: /privacy and /terms list how long an async job's or MCP task's result is kept, the screening of subscription payers, the reduced record of an ended MPP subscription, and the daily count of searches the free search routes turned away.",
      "Docs: the buying-at-volume guide and wiki page state the metered pre-payment refusals for every wire, and the LLM-Gateway wiki page states the provider-refusal 400 for every wire; Self-Hosting documents the payTo variables and `BASE_URL`; every markdown install line pins the agent402-mcp version.",
    ],
  },
  {
    date: "2026-11-09",
    title: "Tool and payment bounds",
    items: [
      "Tools: image-crop and image-dominant-color decode in the image worker pool, like image-resize, image-convert and image-thumbnail, with a 15 s deadline; a busy pool answers 503 and nothing is charged.",
      "Tools: The image tools read each format's header the way its decoder does (a GIF's first frame and its codes, a PNG's chunk list, a JPEG's frame headers, a TIFF's directories) and answer 400, naming what was wrong, when a file's header and contents disagree; an interlaced PNG is inflated under a bound for its declared size, a TIFF decodes from its first image, a CCITT fax page decodes in an isolated process, and TIFF compressions 9 and 34316 are not decoded.",
      "Tools: business-days counts by arithmetic, so a range of any length answers at once.",
      "Tools: markdown-to-html renders every document with the same heading ids as before; documents over 2,500 characters render in a dedicated worker with a 10 s render deadline (400 when the document's markers are the cause, 503 otherwise, never charged).",
      "Tools: json-to-csv writes large sheets in slices and serves up to 10,000,000 cells or 16 MB of CSV; a larger sheet is refused with its row and column counts and how to split it.",
      "Tools: openapi-resolve-refs reuses resolved schemas and serves up to 16 MB; a larger result answers 413 and says to resolve the spec in parts.",
      "Tools: a proof-of-work tool whose input holds a value that cannot be coerced answers 400 with the field named; other errors are unchanged.",
      "Payments: a payment that settles a signed transaction (Solana, Algorand, Stellar) is identified by that transaction alone, and a Permit2 payment by its signed permit, for retries, payer attribution and payer screening; an authorization block no signature covers is removed from the header before anything reads it.",
      "Router: seller-written names and descriptions are cleaned of markdown links and images in a single pass, in time linear in their length.",
      "Router: route-and-execute names no paying chain for a payment header that names two different networks, and answers its ordinary refusal.",
      "Router: a registry-only listing larger than the per-seller tool cap is cut to the cap before the crawl's passes run; stored tools and reported totals are unchanged.",
      "Site: pinned install commands such as agent402-mcp@0.13.31 arrive intact in page HTML for readers that run no script.",
    ],
  },
  {
    date: "2026-11-08",
    title: "Buying at volume",
    items: [
      "Docs: a buying-at-volume guide (/guides/buying-at-volume, wiki page Buying-at-Volume) for agents that buy in bursts: the per-address limits and their Retry-After, retries that never pay twice, async jobs, spend caps in agent402-client, agent402-mcp and agent402-openclaw, which rails settle when, metered model ids and input caps, and the errors to handle. `llms.txt` and the three package pages link it.",
      "Gateway: the `/v1/metered` unpaid-quote 429 carries Retry-After: 60, retryAfterSeconds and a guide link.",
      "Gateway: once a client address has paid (a final 200 that settled on any rail, or a credits debit), its unpaid price checks read against 10 times the hourly figure for the rest of that clock hour and for 10 minutes after each paid call, and past the plain `/v1/metered` quote figure each paid `/v1/metered` call from that address earns 2 more quotes, used within 10 minutes, up to 10 times each figure; on the shared Worker egress address the whole address keeps its ceiling; a refused payment credential still counts.",
      "Docs: a content-pipeline guide (/guides/content-pipeline, wiki page Content-Pipeline): research, script, voiceover, images, transcription, subtitles, dubbing and media checks as paid calls from one wallet, with a runnable example per stage, an end-to-end flow, the stages that run as jobs, spend caps and Tempo pull and push. `llms.txt` and the buying-at-volume guide link it.",
      "Gateway: inception/mercury-2.5 reached its upstream expiration and is no longer listed; a call naming it is served by google/gemini-3.1-flash-lite with the swap named.",
      "Payments: a resend of a payment whose answer was charged but never delivered gets a 503 (replay_pending, Retry-After: 10) while the ledger has not yet confirmed that answer as served; nothing more is charged, and a retry with the same payment receives it.",
      "Payments: when the Tempo relay does not answer whether it claimed a push transfer, the 503 says so (transferClaimed: null); when the ledger records the transfer as owed, the 503 also carries refundOwed: true, and a retry with the same credential that pays for the request voids that debt.",
      "Payments: a Tempo pull payment answered 402 after its broadcast failed is read on chain again (by default 15 s, 45 s and 2 minutes later); a transfer that lands after the 402 is booked as owed, to be refunded.",
      "Payments: a keyed call whose client closes its connection keeps its claim until the run ends, so a retry with the same key gets 409 idempotent_request_in_flight, then the stored answer, never a second run.",
      "Payments: a credits call whose client leaves after the response headers is decided when the response ends: a response of 400 or above, a replay or a cache hit is not debited, and a metered call is debited its metered amount, never the whole hold.",
      "Payments: a card subscription status event that arrives late never reactivates a canceled subscription.",
      "Payments: refund recipients are screened like every payout; a held refund logs a fixed reason and stays owed.",
      "Tools: the company-dossier and financial-research packs return 90 days of Form 4 insider trades; their insider step had been read at the 30-day default.",
      "Tools: wallet-audit looks up metadata for a token the wallet holds, not for the wallet address; a wallet holding no tokens gets a 422 on that step.",
      "Tools: report products, the image edit route and the subtitle-pipeline and search-and-cite packs say model-backed in their descriptions.",
      "Router: a seller's 402 must name the URL requested (the same origin, the same path or the route mounted under a path prefix, and the same query); one naming another resource is refused before anything is signed.",
      "Router: a GET seller is probed at its bare listing URL first; while candidates are compared, the caller's inputs reach one only when that probe answers 400 or 422.",
      "Router: Algorand sellers are paid only at the address their settlement proof names.",
      "Router: when several proven sellers on one chain refuse our payments with no settle between them, routes on that chain are not benched until a payment there settles.",
      "Site: the navigation puts live, status and `llms.txt` in the menus.",
      "Operations: `/api/gateway-status` reports lateSettlements (ok, near_capacity, full, unresolved) for settlements whose outcome was not known when the call was answered, and replayStore (ok, pending) while a settled payment's consumed mark waits to reach the shared store.",
      "Operations: an operator closes an unresolved late settlement as booked owed, paid (with its refund transaction) or dismissed, and each resolution is recorded before the entry is dropped; unresolved entries are read on chain again every 6 hours and close once the chain answers.",
      "Operations: a Tempo pull transaction that lands after its 402 is booked as owed even past the per-process watch bound or across a restart: every watch is on record, and a one-minute sweep reads any the process did not finish.",
      "Operations: Tempo subscription gas sponsorship has a rolling 24 h ceiling on transactions and fees, with a fifth of each held for renewals; past it a send is refused before broadcast, and `/api/gateway-status` reads subscriptionFeePayer.ceiling=reached.",
      "Privacy: the shared record that an address paid recently is keyed by a keyed hash of the address, never the address or a plain hash of it, and expires within the hour; /privacy names it.",
      "Privacy: /privacy says a candidate seller may receive a request's inputs unpaid before it is paid, sometimes more than once.",
      "Privacy: /privacy and `/.well-known/x402` name the Tempo pull credential kept, with its route, amount and payer, until its late-landing check ends (at most 24 hours while the chain cannot be read).",
      "Privacy: /terms says an x402 payment on an EVM chain, or a Tempo transaction, that lands on chain after an error answer is recorded as owed and repaid, and that a repayment is checked against the published sanctions lists first.",
    ],
  },
  {
    date: "2026-11-07",
    title: "onchain-sql price, X data tools, Solana token search, metered chat, OCR and fetch errors",
    items: [
      "Tools: onchain-sql is $0.030 a call (was $0.040), and a call still sends the query service at most 3 queries. The onchain-analyst pack follows the tool's price.",
      "Tools: x-tweet no longer reads the author: the tweet carries authorId, its author username, name and verified fields are null, and its link is the /i/web/status form.",
      "Tools: x-user-tweets is $0.09. Looked up by username, the account's profile still fills user and each row's author. Looked up by id, the author is not read: rows carry authorId, null author fields and the /i/web/status link, and user carries the id with null username, name and verified.",
      "Tools: x-search-recent is unchanged.",
      "Tools: sol-token-search finds a Solana token whose ticker is busy on other chains: when the pair search holds no matching Solana pair, the mints come from a Solana token index (verified first) and their pairs are read by mint. The answer says whether that fallback ran, names both sources when it did, and carries the partial-answer fields. No pair found while a fallback read did not answer is a 5xx, never an empty answer.",
      "Tools: image-ocr answers 422 for a body that is not an image it reads (a PDF, a webpage, an SVG), naming what it got and the formats it reads (PNG, JPEG, GIF, BMP, TIFF, WebP, PNM), and 422 for an image that does not decode or whose header does not give its size, where it answered 500 \"OCR failed: unknown\". An image over 64 megapixels or 32,767 pixels a side is a 422 (image-too-large) before it is decoded, naming maxMegapixels, maxSide, the image's width, height and megapixels, the longest side to downscale to (downscaleToLongestSide, also in fix) and a howToCall with a note to resend the image downscaled. One image over 16 megapixels is read at a time; another waits up to 15 s, then answers 503 (large-image-busy) with Retry-After.",
      "Tools: a tool that fetches a URL answers a source host that times out or refuses the connection with a 504 carrying attribution \"upstream\" and the hint source-timeout or source-unreachable, so a caller can retry later or pick another host.",
      "Gateway: a metered model id written with a hyphenated version (v4-1 for v4.1) is served as the dotted id when that exact id is on the upstream's live list; any other unknown part is still refused. The unknown-model 400 carries suggestions (the closest served ids, at most three) and a howToCall that retries with the first.",
      "Gateway: the metered routes take 200k input chars on every model and more on a model with a larger context window (three chars per window token, up to 1,000,000), each request still quoted from its own body. An input over the cap is refused with maxInputChars, inputChars, a trim-input hint and models whose window takes it, before payment on `/v1/metered/chat/completions`.",
      "Operations: a `/v1/metered/chat/completions` input refusal answered before payment is logged and counted like a handler 400, marked pre-payment.",
    ],
  },
  {
    date: "2026-11-06",
    title: "Ink rail",
    items: [
      "Payments: Ink (chain 57073) is a listed rail: x402 payments settle in native USDC on Ink, named on every surface that lists the chains, with its own chain page.",
      "Payments: a chain page links the service's wallet on the chain explorer even before the rail's first revenue reading.",
      "Packages: the buyer client, MCP server and OpenClaw plugin price and sign Ink USDC accepts, and refuse an Ink accept that names another EIP-712 domain than the token's own (agent402-client 0.8.25, agent402-mcp 0.13.31, agent402-openclaw 0.5.11).",
    ],
  },
  {
    date: "2026-11-06",
    title: "EVM router chains, call hints, package limits",
    items: [
      "Router: the router buys from proven sellers on each EVM chain the operator lists, with the same price binding, validity cap and spending caps per chain as on Base, and each listed chain counts toward the global unsettled-spend ceiling.",
      "Agents: an input-validation 400 carries howToCall: the method, URL and a ready request body from the tool's own example, plus a query-string form where the route serves one; the first-contact 402 body carries the same call, or the method and URL alone when the example is large.",
      "Payments: a cached gateway answer is served only to the payer that settled it, on a payment not already used.",
      "Payments: a Stellar refund or settle confirmation counts USDC only from its pinned issuer, and a refused settle releases the authorization's claims so the buyer can retry.",
      "Packages: the buyer client (with an x402Client), MCP server and OpenClaw plugin refuse to sign an authorization valid for longer than 24 hours, except the client's batched payments, which keep their own limit of seven days and an hour; a held amount is released ten minutes after its authorization expires (agent402-client 0.8.24, agent402-mcp 0.13.30, agent402-openclaw 0.5.10).",
      "Packages: the MCP server redacts its configured keys from every result, error and log line; the OpenClaw proxy removes its credits key from error logs and error answers, and its doctor no longer prints it.",
      "Packages: Tollbooth grants a charged request only when its payment middleware took a payment; a charged request whose method the middleware does not price is answered with a 402, so price every method served (agent402-tollbooth 0.11.0).",
      "Operations: the heartbeat opens one issue when a repository security advisory waits in triage for more than a day; the issue names no advisory.",
      "Agents: a call to a retired tool through `catalog.call` names its retirement date and replacement, as the HTTP route's 410 does.",
      "Operations: retired-route answers are counted by coarse source (client family, referring host, payment rail, HTTP or MCP), with no address, wallet or full user agent kept.",
      "Operations: the EVM wallet alarm also opens when an enabled chain's balance cannot be read for an hour, and the status probe pages on it.",
    ],
  },
  {
    date: "2026-11-06",
    title: "Stellar settle confirmation",
    items: [
      "Payments: a Stellar settle that the chain confirms is matched to the payment it signed: asset, amount and transaction, and each confirmed transaction serves one request.",
    ],
  },
  {
    date: "2026-11-06",
    title: "Router buyer price binding",
    items: [
      "Router: the router's buyer signs exactly the price it checked against its caps, on every challenge version, and refuses a seller accept whose price fields disagree; a live quote with disagreeing fields reads as unpriced.",
    ],
  },
  {
    date: "2026-11-06",
    title: "Settler alarm, direct upstream switch, facilitator map",
    items: [
      "Payments: a payment whose payload declares an x402 version other than the one this server offers is answered with the 402 offer instead of being matched.",
      "Payments: payment headers are read once at intake through one decoder and passed on in canonical form, so every check reads the same payment.",
      "Payments: a Stellar payment's signed authorization is claimed before it settles, so one signed payment is served once.",
      "Payments: the Tempo buyer pays only challenges whose method details it recognizes.",
      "Payments: MPP subscription renewal reconciliation reads the renewal amount in base units and finds a renewal that landed after a timed-out send.",
      "Payments: MPP subscription activation signs with its own 25 s validity window, so a timed-out activation cannot land after its answer.",
      "Operations: a subscriptionRenewals status word reads unconfirmed when an MPP subscription renewal has stayed unconfirmed for longer than its alert window, and the heartbeat and status Worker page on it.",
      "Operations: a robinhoodSettler status word reads relayer when our own relayer has settled Robinhood Chain sales in place of the listed facilitator for longer than its alert window, and the heartbeat and status Worker page on it.",
      "Operations: the manifest's facilitator map names only chains this server offers.",
      "Payments: a 402 exposes to browsers only the headers it carries, and the MPP charge challenge leaves out the output schema the x402 challenge already holds, so every 402 stays well inside common header limits.",
      "Gateway: an optional direct inference upstream, off unless set, serves listed models on the chat wire with zero data retention requested on every call, and falls back to the usual route on any failure; while it is configured, the privacy page names it under third parties.",
      "Operations: the repo's paid buy scripts price offers from a known asset table, sign only the amount that passed their cap, and refuse a target outside this service unless told otherwise.",
      "Packages: viem is 2.57.16.",
      "Packages: agent402-client 0.8.23, agent402-mcp 0.13.29 and agent402-openclaw 0.5.9 price an offer by the field its challenge version signs, check the signed amount before sending, and openclaw removes its per-call cap only with an explicit acknowledgment.",
      "Packages: agent402-client and agent402-mcp keep a sent payment's signed amount held against their caps until its authorization can no longer settle, and an error after sending reports the payment as unknown rather than unpaid.",
    ],
  },
  {
    date: "2026-11-05",
    title: "Robinhood facilitator order, public-index disclosure, job buys",
    items: [
      "Payments: on Robinhood Chain the server settles through the first listed facilitator whose /supported confirms exact at boot, so a primary that does not answer then leaves the rail on the next one; a listed facilitator's refusal that is not about the buyer's payment moves to the next listed facilitator before our own relayer, and a refusal about the payment itself is never retried.",
      "Privacy: when the facilitator that settles Robinhood Chain publishes settlements on a public index, the privacy page names it and what it publishes, the terms, `/.well-known/x402`, `llms.txt` and the Robinhood page point there, and the pages print the date it began.",
      "Operations: the operator view of first-call grants counts refusals of wallets that never paid by reason and route, apart from returning buyers, so a route a newcomer wanted shows up by name.",
      "Operations: every Playwright install in CI goes through the bounded apt helper, and a guard fails any workflow step that runs apt directly.",
      "Operations: the listing pass and the other catalog buy scripts send Prefer: respond-async to slow routes and follow the job to its answer; a failed job counts as a failed buy, and records keep a job's state, never its link.",
    ],
  },
  {
    date: "2026-11-05",
    title: "Payment libraries on x402 2.30, a wider unproven lane, one spend workflow",
    items: [
      "Payments: the x402 libraries are 2.30.0 and mppx 0.17.1. A money or identity check that runs before verify or settle and fails refuses the payment with a 402 and charges nothing; a Tempo charge whose broadcast is rejected as a replay recovers its receipt instead of answering a new 402.",
      "Router: on Base an unproven seller is tried at a higher per-call ceiling, paid at its own live 402's payTo, under a daily cap per seller and one across all unproven sellers.",
      "Router: the unproven lane's terms name only the daily caps that are switched on, and the seller-trust and seller-dossier examples show the lane as the tool answers on a default host.",
      "Tools: linkedin-article takes images only from fast-tier links its resizer can read; the fast tier still serves WebP to buyers.",
      "Router: the per-seller unproven cap keys a path-scoped seller on its origin plus prefix, so tenants on one host keep their own day; each cap window keeps a running sum, rebuilt from the window when invalid and at least daily, so an older build during a deploy overlap cannot drift the cap.",
      "Monitoring: the heartbeat signs its paywall read, and the status Worker pages \"Paywall not observed\" after three unobserved runs.",
      "Security: a standing red-team suite runs in CI against the MCP connector, the seller judge, decide, the fetch guard, the router's payer and report prose. MCP refusals quote an echoed name as data, and the listing and judge screens read markup-split, lookalike and tool-abuse wordings of the same text.",
      "Router: route-execute is graded step by step in CI: 56 fixed tasks run the real paid server, resolver and payer against stub sellers and check every step from the candidate set to the receipt. The unproven lane reads the same verdict as the public label, at the seller's live payTo, so a seller paid at a shared settlement wallet is not tried there.",
      "Security: in `FREE_MODE` identity-bound routes take no wallet identity from an unverified payment header (memory uses its demo namespace, the others answer 400); `TRUST_PROXY_HOPS` defaults to 0 when unset, with a boot warning; MCP prompt arguments are quoted as data, bounded and stripped of hidden characters; a paid server answers a job created by a `FREE_MODE` server as not found.",
      "Upgrade note: `TRUST_PROXY_HOPS` unset now reads 0 (it read 1), and an explicit 0, which used to read as 1, is honored: set `TRUST_PROXY_HOPS`=1 behind one edge proxy. With no hop trusted, the server warns once when a loopback or private peer sends X-Forwarded-For. Without it, every visitor behind the proxy reads as the proxy's one address and shares its rate limits.",
      "Limits: the unpaid price-check budget counts per client address (an IPv6 /64 as one) whatever the User-Agent; a named indexer or search crawler reads against ten times the budget on its address, each User-Agent on Cloudflare's shared Worker address gets its own budget under a ceiling for the address, and only our signed probes are exempt.",
      "Index: a failed paywall check is re-run after 24 hours and when a seller registers again, and the check skips a templated route.",
      "Gateway: `/v1/images/fast` now falls over to Recraft V4.1 Flash (WebP) and `/v1/images/generations` to MAI-Image-2.6 Flash (PNG), ahead of GPT-5 Image Mini's upstream expiry; the former id is still accepted in model. The live model guard checks every image, video and speech link's upstream expiration date.",
      "Speech: `/v1/audio/speech` and the `/api/tts` backups move from MAI-Voice-2 and MAI-Voice-2-Flash (upstream expiry 2026-12-31) to MAI-Voice-2.1 and MAI-Voice-2.1-Flash, with a distinct English voice per voice name; the former model and voice ids are still accepted.",
      "Pages: operator pages tell search engines not to index them, and the sitemap lists only pages that are their own canonical.",
      "Pages: structured data names one site entity, Agent402, part of Havok Holdings LLC, as every page's author and publisher.",
      "Pages: report, skill, blog, guide, docs, category and marketplace pages show a breadcrumb trail that matches their structured data, and seeded SEC report pages carry the date of the newest filing they show.",
      "Surfaces: the agent hosts guide adds Agent402 to a HarnessRouter workspace as a remote MCP server under Add-ons, with a harness create that lists the connector, the free proof-of-work tools, and how paid tools answer on the connector.",
      "Operations: the spend jobs run from one workflow, each behind the same approval; only the listing pass is scheduled (weekly, still waiting for that approval, and paging only when it ran and failed).",
      "Packages: agent402-mcp 0.13.28 runs on x402 2.30 and MCP SDK 1.32.2, and every install pin names it.",
    ],
  },
  {
    date: "2026-11-05",
    title: "Audio-only decoding, refused redirects answer 400, documented gateway fields",
    items: [
      "Index: the index keeps at most 5000 tools per seller, described tools first, and shows the listed count beside it.",
      "Index: a seller listing that cannot be read is dropped alone; every other seller still routes, and `/api/gateway-status` gains containedTurns and brokenListings.",
      "Gateway: on the Messages wire, citation text counts against the tier's input cap.",
      "Tools: media-info, audio-convert and audio-normalize decode audio streams only. media-info still lists every stream: a video, image or subtitle stream is read from the container headers and carries decoded: false, with null for a resolution only its decoder would know. A file with no audio stream converts to nothing and answers 422, as before.",
      "Tools: render and screenshot answer 400 (not charged) when the page's navigation is redirected to a host the browser may not load, instead of rendering the refusal as the page.",
      "Tools: html-frames runs documents in a browser of its own with the JavaScript JIT off, so WebAssembly is not available to a document; plain script, canvas, SVG and CSS animation render as before. After 5 failed documents from one payer in 10 minutes, the next answers 429 with Retry-After.",
      "Tools: a2a-card-fetch answers the address check's 400 for a host it may not reach, the same answer every URL tool gives.",
      "Tools: URL tools answer 503 with Retry-After when this server's resolver cannot answer a lookup, and the one 400 for a name that does not exist. A host name without a dot is answered with that 400. favicon-grab refuses a non-http scheme.",
      "Gateway: the Responses and Messages wires pass each input item, content block and tool on with its documented fields only.",
      "Index: a seller registration naming one of this server's own hosts is refused.",
      "Index: a seller listing with a number, object or array where text belongs is stored with text fields (numbers become their digits, anything else is dropped), and every seller page, route and search reads it as text.",
      "Reports: a public report's JSON has its own address, /reports/public/<id>.json.",
      "Packages: agent402-client 0.8.22 resends its own request once when the connection failed before any answer (a closed keep-alive socket), with the same headers and Idempotency-Key; retryResets: false turns it off. A caller's payFetch is not wrapped; resetRetryFetch is exported to put under a payment wrapper.",
    ],
  },
  {
    date: "2026-11-04",
    title: "Office files from data, shorter pages, one page per adapter",
    items: [
      "Gateway: inception/mercury-2.5 leaves the auto tier's fast band ahead of its upstream expiration on 2026-11-08, a date every model of its family carries. A call naming it is served as itself until that day, then by google/gemini-3.1-flash-lite at the tier and price of the route called, the swap named in agent402_model_substituted.",
      "Tools: new xlsx-create, docx-create and pptx-create ($0.003 each, wallet only) turn structured data into a real Office file in one call, answered as base64 with its size, content type and filename, the same shape as the PDF tools. xlsx-create takes sheets of rows (arrays, or objects with an optional column order) with a bold, filled, frozen header row by default, optional header styling, column widths (auto-sized otherwise) and number formats; every cell is a literal value and text that starts with `=`, `+`, `-` or `@` is written as text with the Text format, never a formula. docx-create takes a title and markdown (headings, emphasis, lists, task lists, tables, code blocks, quotes, rules, links). pptx-create takes slides with a title, bullets in up to five levels, an optional table and speaker notes, plus an optional title slide.",
      "Tools: the Office builders fetch nothing: a link is written as a hyperlink and an image as its alt text linked to its address. Each call is bounded (sheets, rows, cells, slides, bullets, table sizes and table cells, 100,000 characters of text in a request body of up to 2 MB, an 8 MB file): an input cap answers 400 naming it, the file size cap and the build deadline answer 422, and the file is built in a worker thread.",
      "Surfaces: the agent hosts guide adds Agent402 to a Paperclip company as a custom MCP server, with the free proof-of-work tools, how paid tools answer on the connector, and the per-action Allowed, Ask first and Off settings.",
      "Surfaces: the home page is five blocks: the hero with the live payments panel, the agents and people doors (the free tier in two lines, Decide as a table row), three short claims with one row of chain marks, a two-line seller block, and four questions. The seven full claims and the comparison table moved to /docs#why (/why and /compare redirect there); the seller board lives on /leaderboard, the demand ranking on /tools/bestsellers and the proof-of-work demo on /playground, each linked from the page.",
      "Surfaces: /agentic-finance, /sell, /what-is-x402, /what-is-mpp, /faq and /docs read shorter: one-sentence openings, one call to action per target, one x402 vs MPP table (on /what-is-x402), FAQ questions grouped under headings, and /docs titled Docs; /terms states that prepaid credits are not currently sold.",
      "Surfaces: chain pages and /marketplace keep their shared legend and scope notes in one collapsed \"About these figures\" block; each framework adapter has one page at /integrations/<slug> with its configuration table (/docs/adapters/<slug> redirects there); tool, integration and /markets pages share one failed-call footnote; openings name the chain count and link the one chain list on /pricing; page titles are plain descriptions.",
    ],
  },
  {
    date: "2026-11-03",
    title: "Replay claims at a deploy, pending settles explained, sweeps follow jobs",
    items: [
      "Payments: while another container may be serving (more than one replica configured, the first 120 seconds after a container starts serving, set by `DEPLOY_OVERLAP_SECONDS`, or a drain), a paid call on any route answers 503 with Retry-After when the shared payment store does not answer, before any payment is verified or settled. A lone container past that window serves fast routes on its own claim, so a store outage does not stop sales; a long-running route needs the shared store as before.",
      "Payments: a re-sent x402 payment is matched by its network, signed payer and nonce, so two wallets or two networks signing the same nonce are two payments; marks an earlier build wrote are still honored across a deploy.",
      "Payments: a settle fallback that answers pending with a transaction is read on chain like the primary's, and the call is served once the transfer to us is proven. When no noted transaction is confirmed in time, the 402 says so: reason settlement-unconfirmed, retry watch-transaction, the network and the transactions to watch, and that a transfer which still lands is booked as owed and repaid after on-chain proof. Listed on `/x402-test`; the no-receipt exception on /agents.md, /llms-full.txt and the guides names this case beside a timed-out settle and a disconnect during settle.",
      "Payments: a buyer whose connection closes while its settlement is already in flight spends no hang-up forgiveness budget: the log reads SETTLE UNCONFIRMED (a late transfer is booked as owed) in place of NOT CHARGED, and SETTLE WITHHELD when no settlement was sent.",
      "Payments: a settlement sent while the buyer was connected is a settlement outcome whether or not the buyer stays: one that fails after the buyer closes counts toward the wallet's settle breaker and the composite guard like one whose buyer stayed, and one that succeeds records the sale beside the owed charge. The \"settlement sent\" mark is set where the charge leaves: a settle the authorization claim refused is never read as sent, so that hang-up spends forgiveness budget as an abandoned run and feeds the breaker nothing.",
      "Payments: the Tempo gate and the card gate require the shared replay claim on the same rule as the x402 dispatcher: on a long-running route always, and on every route while another container may be serving (more than one replica, a deploy's overlap window, a drain). With the shared store configured but unreachable, a Tempo pull or push credential or a card credential is refused 503 with Retry-After before the handler runs, before a push transfer is claimed and before a card is captured; past the window a lone container serves on its per-process claim.",
      "Payments: a settled payment's consumed mark in the replay guard keeps the guard's default hold (one hour). Only a grant that was not settled (a hang-up the forgiveness budget forgave) is held to the authorization's own validBefore plus a margin, since that authorization is still live on chain. The privacy page and the readsOnly list under payment.dataHandling on `/.well-known/x402` name the mark (a digest of the payment's network, signed payer and nonce) and the same hold.",
      "Tools: onchain-sql is $0.040 a call (was $0.020), and a call sends the query service at most 3 queries: the query itself and up to 2 recovery runs (the row-size measure, then the filtered run or a small re-run). A call that reaches the cap without an answer is the uncharged 422 with hint narrow-query; the original query is never resent, and small rows served from the re-run are marked truncated with a note naming the cap. The onchain-analyst pack follows the tool's price.",
      "Tools: an upstream read that would start with under 5 ms of its budget is refused as the budget's deadline before any request leaves, instead of leaving with a cap too small to use.",
      "Surfaces: a seller's own rows on `/api/index?seller=` carry the same executeVia fields as route rows (callable now, its lane, or when it becomes eligible). html-frames' published example fits its 402 whole, and a paid sweep that meets an example the 402 shortened replays the full one from `/openapi.json` instead of the placeholder.",
      "Operations: the Bazaar keep-alive sweep follows a slow route to its settlement: a route that refuses a synchronous paid call is called again with Prefer: respond-async and its job polled at the Retry-After it names until it succeeds or fails; a failed job's status and body are read from its error, and it is never retried as a second paid job. The deploy job validates the new build's flagship Bazaar listings after the deploy is verified, keyless, up to three runs a minute apart: a clean run passes, an INVALID run with no clean run fails the job, and three unreadable runs warn.",
      "Operations: every shared-store wait (the hang-up ticket, the per-payer spend reserve, journals, idempotency, the first-call store, the shared market-data and geocoding reads, the cache, the database ping, lease release, the shared limiters) counts loop time, so an answer that landed while the loop was held is read before the deadline expires instead of being booked as a store that did not answer.",
      "Operations: the revenue snapshot's boot warm-ups (a scan of every rail over public chain RPCs) are off under `X402_INDEX_CRAWL`=off, `X402_SYNC_ON_START`=false or `REVENUE_WARMUP`=off; before, two of them ran on every boot that configured a wallet, test boots included.",
    ],
  },
  {
    date: "2026-11-02",
    title: "Agent front door",
    items: [
      "Surfaces: `/llms.txt` (after its title, summary, base URL and full-text link), /agents.md and the MCP `server.describe` answer open with the same three-line front door: the first call (`web.search`, with `web.answer` beside it) at its catalog price; access with no account or API key, led by the proof-of-work tools that run free with no wallet (counted from the catalog, listed at `/api/pow`), then pay per call in the stablecoins and over the wires this server offers (named from its live configuration); and when to use the service and when not to, linked to /agents.md. server.describe's startHere.firstJob opens with the same first call. With `FRONT_DOOR_402`=on, the unpaid 402 body also carries the access line and the /agents.md link (off by default). Rails and wire detail follow unchanged.",
      "Surfaces: new /agents.md (text/markdown, free): the front door, then \"When a call fails\" (four recovery lines, each scoped to where it holds), then how to connect, pay and find more tools. Linked from `/llms.txt`, listed in the sitemap and `robots.txt`.",
      "Surfaces: the OpenAPI info description and the `/.well-known/x402` summary lead with what the first call returns for its price.",
      "Discovery: the Bazaar listings of web search, web answer, news search and browser render say what one call returns; the search and news sample outputs show two results with a matching count.",
      "Tools: when shareable answers are enabled (`ANSWER_SHARE`=on, off by default), `web.answer` takes share=true (same price): the answer also carries share: { url, cardUrl, expiresAt }, a public page of the question, the answer and its cited sources with a 1200x630 preview card, written only once the call settles and kept 30 days (then 410 expired for 90 days; the operator can remove a page, 410 removed). The question is labeled as the caller's; the record is at /answers/<id>.json. The page is not indexed; /privacy describes what it keeps.",
      "Payments: a Solana payment refused because the paying wallet has no USDC account or less USDC than the price now says so (reason no-token-account or insufficient-funds, retry fund-wallet, Retry-After 300) and asks for the wallet to be funded or another listed network, instead of asking for a fresh signature. A wallet refused this way three times in ten minutes gets the same answer without a new check until its Retry-After passes.",
    ],
  },
  {
    date: "2026-11-02",
    title: "Paid answers on a pending settle",
    items: [
      "Payments: an EVM payment whose transfer confirms moments after the facilitator stops waiting for it now receives its answer, instead of a refusal and a later refund: when a settle comes back pending with a transaction, the server reads that transaction on chain for a few seconds and serves the call once the transfer to us is proven.",
    ],
  },
  {
    date: "2026-11-02",
    title: "Router on Tempo and MPP, CDP headers built in-house",
    items: [
      "Router: route-execute moves on to the next Tempo seller when a seller fails before any payment left, as it does on every other chain; each seller is paid with its own freshly signed credential.",
      "Router: a Tempo seller's error after payment is reported as \"it may have been charged\", unless the chain shows the payment was never taken, which is read only when the caller's answer window outlasts the payment's expiry.",
      "Router: an MPP seller whose own `llms.txt` example takes a list (for example urls: [...]) receives a single url, query or id in that shape; the receipt's paramsAdapted names the rename. An ambiguous case is sent as written, and a seller with a published input schema is unchanged.",
      "Payments: the CDP facilitator's auth headers are built by the server itself, so a self-hosted server no longer installs @coinbase/x402; the same CDP key variables apply.",
      "Surfaces: /revenue's MPP table shows each rail's last settlement by date, marked \"ours\" when it was our own, as the x402 table does.",
    ],
  },
  {
    date: "2026-11-02",
    title: "New pro models, the 2026-12-11 retirements, MCP install text, lite search, Stellar RPC",
    items: [
      "Gateway: the pro tier serves openai/gpt-6.1-terra (and its -pro twin) and moonshotai/kimi-k3.1-pro, both with a 1M-token context and tools.",
      "Gateway: gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro are served as themselves until 2026-12-11, then by their named gpt-5.6 successors at the tier and price of the route called, the swap named in agent402_model_substituted.",
      "Gateway: gpt-5-codex and gpt-5-chat-latest, shut down upstream, are served on the premium and metered tiers by gpt-5.6-sol, the swap named.",
      "Gateway: the metered tier's default model is Claude Haiku 5.5. A call that names no model but sends temperature, top_p, top_k, an assistant prefill or a fixed reasoning budget is served by Claude Haiku 4.5 instead of a 400; `/v1/models` and the route descriptions name both.",
      "Gateway: the base tier falls back to gpt-6-luna, then deepseek-chat, when the requested model has no available host, as the nano tier does.",
      "Judgment routes run Jev 1.14.0.",
      "Surfaces: `server.describe`, `llms.txt` and the README offer the hosted connector at https://agent402.tools/mcp in place of an add-server form that has closed.",
      "Packages: agent402-mcp 0.13.27 carries the same `server.describe` install text, and every install pin names it.",
      "Tools: exa-search accepts type \"lite\": the fastest search, served from cached pages, with every filter the tool takes. Its published example runs it.",
      "Facilitator: on pubnet an RPC already on version 30 is tried first, ahead of the Protocol 30 vote, and startup logs each RPC's version with a warning for one below protocol 30.",
    ],
  },
  {
    date: "2026-11-01",
    title: "Payment libraries on x402 2.29, model \"default\" served",
    items: [
      "Payments: the server runs the x402 2.29 libraries (core, express, evm, svm, stellar, avm, fetch, extensions) and mppx 0.13.6, and agent402-mcp 0.13.26 runs x402 2.29 core, evm, svm and fetch. The 402 challenge a buyer echoes back is unchanged in size, and a free-tier tool's 402 body still leads with its proof-of-work option.",
      "Payments: the router pays an Algorand seller that advertises the full genesis-hash network id, echoing the seller's own accept.",
      "Gateway: model \"default\" on any chat wire is served as the tier's default model, exactly as an omitted model is, and the metered 402 quotes it that way.",
    ],
  },
  {
    date: "2026-10-29",
    title: "The transactions page updates itself, every rail by name, a cleanup",
    items: [
      "Surfaces: an open /revenue page reads its figures again every minute while the tab is visible (the headline and the rail and MPP tables; the chart every fifth minute), for the same date range (a preset range moves with the day). A failed read keeps what is shown.",
      "Surfaces: /revenue's timestamp line says when the payment figures were last read from the chains (every 5 minutes) apart from the rail status scan behind the Status column (every 4 hours).",
      "Packages: agent402-mcp 0.13.25 accepts every rail by name in `AGENT402_NETWORKS` (monad, celo, avalanche, sei, optimism, stellar and algorand joined base, polygon, arbitrum, robinhood, arc and solana); a raw CAIP-2 id still works.",
      "Tools: dex-pair, dex-pool and dex-quote answer on a deployment without a provider key, reading public nodes the way evm-rpc does.",
      "Payments: on Algorand the route-execute tiers settle to the router's own spending wallet, as they do on Base. Every other route on Algorand settles to the treasury as before.",
    ],
  },
  {
    date: "2026-10-29",
    title: "The metered gateway leads, speech quoted from the text, each sale's arrival path",
    items: [
      "Surfaces: the metered gateway (`/v1/metered/chat/completions` and its Messages and Responses twins) is the default way to call a model on `/llms.txt`, the openapi guidance, SKILL.md, the connector's `server.describe` and `payment.info`, the home page, the FAQ, the x402 guide, the README and the wiki: the 402 quotes the request from its body (the input estimated from its tokens with headroom, plus max_tokens), and on x402, Tempo and credits settlement never exceeds that quote; a card payment adds the processor fee. The flat tiers stay as the predictable-price option, and a flat chat tier's unpaid 402 names its metered twin in meteredTwin.",
      "Surfaces: a retired route's 410 carries a Sunset header with its retirement date and, when a replacement is live, a Link header with rel=\"successor-version\" naming it; the retired pairwise converters name `/api/unit-convert`. The JSON body is unchanged.",
      "Surfaces: `/api/revenue`'s cacheSeconds is the HTTP max-age it sends; refreshesEverySeconds and nextRefreshAt state the cadence of the rail scan behind it. The privacy page (dated 2026-10-29) says the sales ledger keeps how a paid call arrived.",
      "Speech: `/api/tts` and `/api/tts-hd` are quoted per request from the length of the text, a floor plus a per-character rate rounded up to the next $0.001, so 2,000 characters costs what the flat price did; the cap stays 2,000 characters on both. The 402, Tempo and credits all read the quote, and `/api/pricing`, `/openapi.json`, the tool pages and /llms-full.txt publish the range and the formula. `/api/dub` keeps its cap and price; `/api/tts-lite` stays flat.",
      "Speech: `/api/tts` and `/api/tts-hd` are called directly; route-execute refuses routes quoted per request, so the 402 carries the real price.",
      "Packages: agent402-client 0.8.21 takes a userAgent option (a calling package's own product token, sent before the client's). agent402-mcp 0.13.24, agent402-agentkit 0.1.10, agent402-ai-sdk 0.2.12, agent402-anthropic-tools 0.1.13, elizaos-plugin-agent402 0.2.10, agent402-google-adk 0.1.12, agent402-langchain 0.2.12, agent402-llamaindex 0.1.13, agent402-openai-agents 0.1.13, agent402-openai-tools 0.1.13, agent402-strands 0.1.13 and agent402-langchain 0.1.6 on PyPI name themselves in the User-Agent of every request; the adapters that pass it require agent402-client 0.8.21 or later. agent402-openclaw 0.5.8 ships its README's metered-default wording.",
      "Packages: agent402-mcp 0.13.24 pins viem, @solana/kit and @modelcontextprotocol/sdk to exact versions, so an install resolves the signing libraries it was tested with. agent402-tollbooth 0.10.8 accepts the x402 packages from 2.0.0 up to, not including, 3. agent402-openclaw 0.5.8, agent402-agentkit 0.1.10 and elizaos-plugin-agent402 0.2.10 cap each optional peer below its next major (the x402 packages and viem below 3, @coinbase/agentkit below 1, zod below 5); agent402-ai-sdk 0.2.12 caps ai below 8 and agent402-llamaindex 0.1.13 caps llamaindex below 1.",
      "Operations: each sale records the path it arrived on (the hosted connector's loopback, one of our client packages by its User-Agent product token, or HTTP; earlier rows read unknown). The operator sales and tool-failure views group by that path, and an operator cohort view lists wallets past a per-day distinct-tool or per-hour call threshold beside a daily series without them. Public figures are unchanged. An operator test wallet that pays the Gateway batched route is booked as our own traffic.",
      "Operations: a catalog call served on the free proof-of-work or trial tier that ends in a 5xx counts on its own lane of the operator tool-failure view, beside a per-rail breakdown; the toolFailures word on `/api/gateway-status` reads paying buyers' outcomes, and free outcomes only when a tool fails nearly every free call.",
      "Limits: a request body nested more than 64 levels deep answers 400; a compressed request body (any Content-Encoding) on the large-upload routes answers 415; a large upload while this host's in-flight upload budget, or one address's share of it, is full answers 503 with Retry-After; repeated unpaid large bodies from one address to a quoted route answer 429; a PDF whose streams decode past the processing limits answers 422, and a PDF call while the PDF workers and their queue are full answers 503 with Retry-After; base58 text is capped at 4,096 characters (400 past it). None of these is charged.",
      "Live view: where a network holds the event stream back, the page switches to short polls of `/api/poll` after 8 seconds and keeps updating; its status label reads the connection, so a quiet minute on a working connection reads live.",
    ],
  },
  {
    date: "2026-10-29",
    title: "Lost answers booked at the paid price, budgets fitted under the cap, Algorand by its CAIP-2 id",
    items: [
      "Payments: a card report bought at checkout is generated from the Stripe webhook as well as from the success page, so a buyer who closes the tab still gets it.",
      "Payments: an async job or MCP task whose settled answer was lost is booked as a debt at the price the buyer paid on its chain (premium and floor included, or the metered amount), with the x402 settle receipt as proof.",
      "Payments: a streamed metered call paid with prepaid credits is debited at the usage its last frame reports, not at the quote held when it started.",
      "Payments: a card report refund that could not be sent is read on the refundsOwed word of `/api/gateway-status`, so the status probe and the heartbeat page on it.",
      "Payments: a buyer that leaves while its payment settles is charged, and a resend of the same payment voids the debt and is served the answer, and a resend after the refund was paid is refused. A hang-up forgiveness ticket is priced on the chain the verified header names.",
      "Payments: a refusal on a Tempo push payment says the transfer was claimed and a refund is owed; copy that says a refusal is not charged names x402, the rail that holds on.",
      "Payments: a credits pack refunded in full before its claim mints no key; a partial refund mints net of it; after minting, a refund takes its amount off the balance and a full refund or a dispute disables the key. A disputed subscription payment drops the subscription from the active list until the dispute is won, which also re-enables a key the dispute disabled.",
      "Payments: the unpaid-quote limiters and the gateway cache count a payment header only when it decodes to a payment on a chain this server sells on.",
      "Payments: agent402-client 0.8.20 pays the Circle Gateway batched accept on Arc and Base with the gateway option (an EIP-712 signer whose address holds a USDC deposit in Circle Gateway): the authorization is signed under the Gateway domain the accept carries, the caps hold before the signature, a pending settlement is resent with the same header, and a 402 with no batched accept falls back to the payment fetch. Off by default. A refusal for a short Gateway balance says to deposit, not to fund the wallet, and reads no wallet balance. The mechanism is on the wiki's Circle Gateway page and in the x402 guide.",
      "LLM gateway: a reasoning or thinking budget is fitted under the output cap the price covers on the chat, Messages and Responses wires, or refused with a 400 when the provider's floor leaves no room.",
      "LLM gateway: `/v1/audio/speech` stops walking links once its timed-out budget is spent, and a stream the upstream dropped after its first frame ends with an SSE error frame instead of silence.",
      "LLM gateway: o4-mini is served by gpt-5.6-terra and the answer says so in agent402_model_substituted; the premium tier no longer lists it.",
      "Payments: a Solana, Stellar or Algorand x402 payer is screened against the sanctions list after its payment verifies, as an EVM payer already was; a listed signer is refused before the tool runs.",
      "Router: a Solana payer's route-execute leg runs under a time budget, as the Algorand and Tempo legs do; a resolve that used it up is refused before anything is signed.",
      "Router: purchases the router makes with our own wallets never count toward a seller's settlement proof, on every source the floor reads.",
      "Router: `/api/route` serves a seller's name, homepage, description and tags through the same listing screen as the index, and our own catalog is recognized by canonical host, a redirected manifest included.",
      "MCP connector: `server.describe` no longer lists the client names seen since boot; a paid call is booked once, by the route it reaches; tasks/cancel reaches a task running on another replica.",
      "MCP connector: a paid blocking call to a slow route from a client without the tasks extension is refused before any payment, with the guidance the HTTP route gives; the free-tier limit copy says the figure is shared across replicas.",
      "Surfaces: each chain's settlement premium is published as payment.premiumUsdByNetwork on `/api/pricing`, in `/llms.txt`, in the openapi guidance and on the connector's `payment.info`, beside the per-chain floors.",
      "Surfaces: Algorand mainnet is offered under its 32-character CAIP-2 id; a payment naming the older full-hash id still settles. agent402-client 0.8.20, agent402-mcp 0.13.22 and agent402-openclaw 0.5.7 read both spellings; the earlier client matches only the old id. agent402-mcp 0.13.22, elizaos-plugin-agent402 0.2.9 and agent402-agentkit 0.1.9 describe a credits key as sold or already issued, and the mcp package shows a buy link only while the service's `/api/pricing` says credits are on sale.",
      "Surfaces: /health answers cross-origin requests, and a cdnOrigin word on `/api/gateway-status` reports whether a CDN-range peer reached the origin without its edge secret.",
      "Surfaces: `/.well-known/x402` states under payment.dataHandling that payment annotations are not read as readsAnnotationFields, which replaces readsPaymentMetadata; the privacy page names readsOnly and readsAnnotationFields.",
      "Surfaces: the router's dispatch legend on `/api/index` carries settlementNetting (on or off) and its self-funded reason says it is read only while netting is on; a seller's historyLegend says a crawl outcome counts the routes found, from the manifest or from an OpenAPI, `agents.json` or `llms.txt` read.",
      "Surfaces: the home page labels a seller whose name reads as a page title by its host.",
      "Surfaces: the privacy page carries a rights section for readers in the EU and the UK, and its backups wording names the state database.",
      "Operations: the operator view of a public surface reads X-Operator-Token only; an Authorization header there is a buyer's credential. An operator session is known on every operator route across containers.",
      "Operations: the nightly backup runs once a night across replicas; deploy and probe steps that run package code see no job secret; @hono/node-server 2.1.3 in the root and mcp overrides; the agentkit-live lockfile installs again.",
    ],
  },
  {
    date: "2026-10-28",
    title: "Prepaid credits for our own services, with a daily limit and sales tax handled",
    items: [
      "Prepaid credits are a prepayment for Agent402's own services, for business and developer use: not cash, not transferable, never expiring, with no fees. The terms and privacy policy (both dated 2026-10-28) say so, and the checkout shows the rules.",
      "Routes that buy from an outside seller with our wallet (the router's execute tiers, seller-payability, decide-execute and the flight routes) take a wallet payment over x402 or MPP on a chain; prepaid credits and per-call card payments are refused on them with reason third-party-purchase.",
      "One buyer may buy at most $1,000 of credits in any 24 hours, matched by email or card; a purchase past that is refunded in full and issues no key, decided one buyer at a time across servers.",
      "A decision paid with prepaid credits or a card earns no execution credit, so card-funded value never pays decide-execute.",
      "An unspent credits balance under $10 is refunded on request, and a refunded or disputed purchase disables only the key it issued.",
      "Unknown or malformed credits keys are counted per client and shown to the operator; a valid key is never refused because of them.",
      "Credits checkout asks for a billing address, offers a business tax ID field and requires the business-use and terms answers, which the key keeps. A buyer billed in the EU or the UK enters a VAT number, or the purchase is refunded and issues no key. Prices are the same everywhere and include North Carolina sales tax on generated speech, audio and video for a buyer billed in North Carolina by card, which each of those tools' pages states.",
      "agent402-mcp 0.13.21 lists `router.execute` only with a wallet key; agent402-client 0.8.18, agent402-openclaw 0.5.6, elizaos-plugin-agent402 0.2.8 and agent402-agentkit 0.1.8 carry the updated credits wording.",
    ],
  },
  {
    date: "2026-10-28",
    title: "Cache answers keyed on every input, steadier geocoding and ENS lookups",
    items: [
      "The response cache keys each answer on every input the call sends, so calls to geocode, place-search, fx-rate, weather-alerts, earthquakes and the other cached tools with different inputs never share a cached answer. An answer from the backup geocoder is kept for 10 minutes.",
      "Decide keeps the task's letter case when it reuses a plan, so tasks that differ only in a URL path or an address get their own plan.",
      "Geocoding sends at most one request a second to its primary source across the service; a call that would wait longer is answered by the backup geocoder.",
      "unit-convert reads Kb, Mb, Gb and Tb as bits; MB, mb and every other unit name stay case-insensitive.",
      "ens-resolve reads through the ENS universal resolver, so names whose records moved (nick.eth) resolve; a name with no owner is found: false.",
      "Payment verification reads Solana transactions sent as version 1.",
      "page-change answers to urlwatch, url-watch and watch-page.",
      "Every paid 402 fits the response-header limit of Node's built-in fetch: a route's discovery block trims its input schema first and points to its full output example when it would not fit.",
      "llm-premium serves the retired o3-mini and o4-mini ids with gpt-5.6-terra.",
      "The Kalshi tools read Kalshi's dedicated API host, every GitHub API call names API version 2026-03-10, and hunter-email-verify fills result from status when the source leaves it out.",
    ],
  },
  {
    date: "2026-10-27",
    title: "agent402-mcp 0.13.20: clearer tool safety labels and pinned install commands",
    items: [
      "agent402-mcp 0.13.20: tools that reach the network are labeled not read-only and open-world, so hosts ask before running them; only the local describe and payment lookups are read-only.",
      "agent402-mcp 0.13.20: `router.execute` and `sellers.list` are listed only when a wallet or credits key is set, or with `AGENT402_SHOW_ROUTER`=1. Calls to them still work.",
      "agent402-anthropic-tools, agent402-llamaindex, agent402-openai-tools and agent402-strands 0.1.12: the npm listings name every settlement chain, Arc included. No code change.",
      "agent402-mcp 0.13.20 and the hosted `/mcp`: every listed tool description is at most 400 characters, cut at a sentence; a paid tool opens with its price. The full description stays on `catalog.find`.",
      "agent402-mcp 0.13.20: install commands are pinned to a published version, and the startup instructions describe the tools and what they do.",
    ],
  },
  {
    date: "2026-10-23",
    title: "Spending caps count the price you pay",
    items: [
      "agent402-client 0.8.17 and agent402-mcp 0.13.19: with a prepaid credits key, a spending cap counts the route's own price, not a higher price another chain's payment option carries, so a budget lasts as long as it should.",
      "agent402-client 0.8.17 takes payNetworks, the chains a pre-wrapped payment fetch pays on, and counts the dearest option on those chains (the dearest of all when none of a quote's options is on them); without it the cap still counts the dearest option on any chain. Its chain names now cover every chain the gateway offers.",
    ],
  },
  {
    date: "2026-10-22",
    title: "Please upgrade the buyer packages",
    items: [
      "Please upgrade to agent402-client 0.8.16, agent402-mcp 0.13.17, agent402-agentkit 0.1.7, agent402-openclaw 0.5.4, elizaos-plugin-agent402 0.2.7, agent402-langchain 0.2.11, agent402-ai-sdk 0.2.11, agent402-google-adk 0.1.11 and agent402-openai-agents 0.1.12 on npm, and agent402-langchain 0.1.5 on PyPI.",
      "Spending caps are checked against the payment that is signed, priced from the assets the package knows, so a payment over a cap is refused before it is signed, whatever amount the 402 quoted.",
      "A request that can carry a payment does not follow a redirect. The package refuses it and names where it pointed, so a signature or a credits key stays with the host you configured; if the new address is the one you meant, set it as the base URL.",
      "A paid call to a slow route (reports, video, the premium image) now sends Prefer: respond-async for a job link, or Prefer: wait=<maxSeconds> to wait on the connection. A paid call with neither is answered 400 before any payment is taken, so a client that would hang up first is never charged for an answer it did not receive. agent402-client 0.8.16 and later is run as a job on its own, and agent402-mcp 0.13.18 with `AGENT402_ASYNC`=off sends Prefer: wait.",
    ],
  },
  {
    date: "2026-10-21",
    title: "Slow routes say so, and jobs show their progress",
    items: [
      "Each slow route (reports, video, the premium image) states its typical and maximum run time on its `/api/pricing` row and `/openapi.json` operation, marks its `/llms.txt` line, and its 402 carries X-Async-Recommended with the same advice in the JSON body. The route-execute tiers, seller-payability and the fast and pro image tiers accept Prefer: respond-async too.",
      "`GET /api/jobs/{id}` keeps its status (working, completed, failed) and adds state (queued, running, succeeded, failed), with a stage (video: submitted, generating, downloading; reports: their named steps), progress from 0 to 1, an ETA and Retry-After on every state that is not final. A route that does not report its own steps shows elapsed time against its typical run, marked as an estimate. Payment still settles only on the delivered answer.",
      "On the MCP connector, every slow paid route runs as an MCP task for a client that declares the tasks extension, and tasks/get carries the same progress.",
      "Faster runs: a domain audit probes in one round instead of three, research reads its source pages at once, the professional article generates its images together, and video checks for its finished clip every 2 seconds once it is due.",
      "agent402-client 0.8.16 and agent402-mcp 0.13.17 send slow calls as jobs and collect them on their own, honoring Retry-After, with progress callbacks and MCP progress notifications.",
    ],
  },
  {
    date: "2026-10-20",
    title: "Dub, loop gate, email guard, page change and MCP package check",
    items: [
      "New tool dub (`POST /api/dub`) translates a text into a target language and speaks the translation in one paid call, priced as the sum of the chat tier and the chosen speech tier and quoted in its 402. The audio comes back as raw bytes with the translation in the X-Dub-Translation header, or as JSON with json: true. A failed step answers an error naming the step and is not settled on x402. Model-backed.",
      "New tool loop-gate (`POST /api/loop-gate`) decides whether an agent loop should continue, stop or escalate after an iteration, with the checks behind the answer and a next step. Budget and iteration limits are checked in code first, and repeats are found lexically before any model runs. Model-backed for the goal and stuck judgments.",
      "New tool email-guard (`POST /api/email-guard`) reads one email the way a mail-triaging agent should before acting on it, reporting hidden text, invisible Unicode, text present in only one part, links whose text names another host, header signals and sentences phrased as instructions to an AI assistant, each with evidence and offsets. No score and no verdict. Deterministic code, no model.",
      "New tool page-change (`POST /api/page-change`) tells whether a public page changed since the last look, with nothing stored on our side. It answers a fingerprint of the readable text (a selector narrows it, ignore entries drop timestamps and counters), and a line diff with a similarity score when the previous text is sent back. Deterministic code, no model.",
      "New tool mcp-package-check (`POST /api/mcp-package-check`) returns the published facts about an npm package that ships an MCP server, read before running it: version and package age, maintainers, provenance, install scripts, dependency counts, deprecation and the GitHub repository the manifest names. Observations only, no score. Deterministic code, no model.",
      "`/api/tts` and `/api/tts-hd` back up ElevenLabs with Voxtral, then Grok voice, then MAI-Voice-2 on the same speech wire, each in all six formats.",
      "New pages: /how-to-pay walks the buyer path on every payment rail, and /speech covers the speech tools, with routes, prices and examples read from the catalog.",
      "On the MCP connector, audio from a paid call comes back as an audio block, with dub's translation kept.",
      "agent402-mcp 0.13.14 requires MCP SDK 1.32.1; the server runs follow-redirects 1.16.1 and hono 4.13.13.",
      "Outbound TLS from the server, the render worker, the Stellar facilitator and the canaries refuses a certificate chain through any of eight intermediate CAs whose keys are reported recoverable, keyed on each key's SubjectPublicKeyInfo hash. agent402-client 0.8.14 and agent402-mcp 0.13.15 apply the same refusal to their own requests on a dedicated dispatcher.",
    ],
  },
  {
    date: "2026-10-20",
    title: "Page speed says what to fix",
    items: [
      "page-speed answers an opportunities array from the same single load, so one paid call returns the measurement and what to fix: the LCP element (selector, size, lazy-loaded or waiting for a web font), render-blocking scripts and stylesheets in the head, images without reserved dimensions or larger than shown, fonts without font-display swap, bytes by resource type and resources over 100 KB, responses sent uncompressed or without cache headers, requests to other hosts, long tasks with the script that ran, layout shifts with the element that moved, and console errors. Each carries the measured bytes or milliseconds behind it, null where the load measured neither. Every existing field is unchanged and the price is the same.",
    ],
  },
  {
    date: "2026-10-20",
    title: "html-frames checks frames against a baseline",
    items: [
      "html-frames (`POST /api/html-frames`) takes an optional compare input: baseline, an array of {t, png} stills, or baselineUrl, a public URL of a second document under the same render contract (window.renderAt(t)), fetched through the public-URL guard and rendered the same way. Each compared frame carries similarity (0 to 1, identical stills score 1) and changedRegions (bounding boxes of the differing cells on a 32x18 grid, largest first, capped and saying so). A compare by baselineUrl renders two documents and is quoted at twice the listed price in its 402; every other body is quoted at the listed price. Deterministic code, no model.",
    ],
  },
  {
    date: "2026-10-19",
    title: "Page speed, HTML frames, and a video retry that collects the clip",
    items: [
      "New tool page-speed (`POST /api/page-speed`) loads one public URL once in headless Chromium on a mobile or desktop viewport and reports navigation timings, LCP, FCP, CLS, total blocking time, transfer bytes, request count, the heaviest resources, render-blocking scripts and styles, and console errors. Its measurement field says it is a single lab measurement from one server location, not field data from real users. Deterministic code, no model.",
      "New tool html-frames (`POST /api/html-frames`) renders a self-contained HTML document with network access refused, calls its window.renderAt(t) for each requested time, and returns a PNG per time plus a contact sheet. Loading and every renderAt share one 25 s budget. Deterministic code, no model.",
      "When the browser pool is full, render, screenshot, page-speed and html-frames answer 503 with Retry-After.",
      "`/v1/videos/generations`: a request that times out answers 504, which is not settled on x402. A wallet payer can send the same request again unchanged within 30 minutes to collect the same clip.",
      "Tools whose upstream is billed per call have a daily call ceiling. Past it, a call answers 503 until 00:00 UTC, and a 503 is not settled on x402.",
      "stock-quote and stock-history read up to the last session the daily bars hold, so a read over a weekend answers instead of being refused.",
    ],
  },
  {
    date: "2026-10-18",
    title: "A guide for new sellers",
    items: [
      "/sell has a New sellers section: listing and being paid by the router are separate gates, how the unproven lane works, and what each routerDispatchReason means with what the seller can do about it.",
      "seller-trust names why our own host is not on the proven lane instead of answering an empty provenBlockers list.",
    ],
  },
  {
    date: "2026-10-17",
    title: "Edit an image with a prompt",
    items: [
      "`POST /v1/images/edits` edits an image from a prompt and one to four PNG or JPEG reference images (JSON base64 or data: URLs, or one multipart image file, so an OpenAI images.edit() client works unchanged) and returns one JPEG of about one megapixel in the first reference's aspect ratio. Model-backed.",
      "`/v1/images/pro` and `/v1/images/fast` gain a fast failover model and keep their 1024x1024 JPEG output.",
      "crypto-news recovers within seconds when every news feed failed once: a retry fetches the feeds again instead of repeating the cached failure.",
    ],
  },
  {
    date: "2026-10-16",
    title: "Both router lanes in seller reports, and pages that read on phones",
    items: [
      "seller-trust and seller-dossier report both router lanes from the router's own verdicts: the proven lane with each route-execute tier that can pay the seller, and the Base unproven tier with its ceiling. routableByOurRouter is true when either lane can pay; routableAsProven keeps the proven meaning.",
      "A crawled seller's price is read the same way whether the seller states it as a dollar label, a number or an object, so label-priced routes count as paid.",
      "Market-data quotes and history answer 503 when the data source stalls mid-answer, and a 503 is not settled on x402. Server instances share one cache of market bars, so a repeat read is served without waiting on the source.",
      "A Solana payment quoted by one server instance and paid on another settles: every instance names the same fee payer.",
      "Site pages read cleanly on phones from 360 px wide: tables become cards, labels stay whole, and text keeps a readable measure.",
    ],
  },
  {
    date: "2026-10-15",
    title: "Questions about images, and search that forgives a typo",
    items: [
      "`POST /v1/judge/vision` (preview) asks typed questions about up to four PNG or JPEG images: a yes or no probability, a choice, a score, or a box that says where something is, as edges from 0 to 1. Name each image and refer to it as `name` in a question. Built on Jev features its maker labels experimental, and model-backed.",
      "`POST /v1/judge/locate` (preview) finds up to four things in one image: each comes back with whether it is there and its box. A box is always returned, so found reads false when the model judges the thing absent.",
      "`POST /v1/judge/long` (preview) runs `/v1/judge`'s questions over a document of up to about 262k tokens in one call.",
      "On `/v1/judge`, jev-latest is the Jev version we have tested, and every answer names the version that served it; jev-preview reaches the newer release.",
      "`/api/find` corrects a one-letter slip in a long word and says what it corrected in `corrected`, and when no tool does the task, the nearest matches it still returns are marked `weak`.",
      "Receipts, usage, attestations, feedback, refund lookups, monitor links and Decide quotes read the same record whichever server instance answers.",
      "Site pages were checked and fixed for color contrast, form labels, link styling and keyboard access to scrolling code and tables.",
    ],
  },
  {
    date: "2026-10-15",
    title: "A complete sanctions list, and steadier search under load",
    items: [
      "sanctions-wallet now reads OFAC's full SDN XML export. Since it launched on 2026-09-12 it read the CSV export, which cuts long entries short: it saw about half of the published digital currency addresses, and some Tron, Dogecoin and other case-sensitive addresses were stored in the wrong case. An address in either group could have been answered as not listed. Every published address is now matched exactly as listed.",
      "Search and routing (`/api/find`, `/api/route` and the MCP catalog tools) bound every uncached search with a deadline and recover on their own if one stalls; under load they answer 503 with Retry-After instead of hanging.",
      "Every published npm package retries a discovery read that answers 503 with a retry delay, a few times and briefly, and never repeats a paid call.",
      "Data tools that wait on an outside service answer 503 naming the service and the step when it does not answer in time, and nothing is charged.",
      "Transcription with diarize:true adds language_confidence, the model's 0 to 1 confidence in the language it detected. Speech requests, and transcription with diarize:true, route only to model providers that do not collect the data, and to zero-data-retention endpoints wherever every endpoint of the model offers it.",
      "stock-quote and stock-history read an end-of-day summary dataset when one is available: the official close and that dataset's total volume, returned as volume. Each answer names its dataset and coverage; a read that falls back to the three-venue feed says coverage three-venue and returns volume null.",
    ],
  },
  {
    date: "2026-10-09",
    title: "A third model behind every judgment",
    items: [
      "`/v1/judge` adds microsoft-decision-1 as a backend. The default order is now jev-latest, then microsoft-decision-1, then gpt-6-luna; name any one first with model. The answer names the model that served, and fallbackFrom when the first was unavailable.",
    ],
  },
  {
    date: "2026-10-08",
    title: "Collect slow reports later, and richer free SEC pages",
    items: [
      "A paid call to a slow route (reports, video, the premium image, decide execute) can send Prefer: respond-async: it answers 202 with a job link at once, and `GET /api/jobs/{id}` returns the answer when it is ready. Payment still settles only on a delivered answer; each slow route now says how long it can take.",
      "An Idempotency-Key call sent again while its first copy is still running gets 409 with Retry-After instead of running twice.",
      "On the chat wires, a model provider refusing the request itself answers 400 with the reason, after failover has tried the next model.",
      "The free SEC company pages add three years of revenue, net income and assets, twelve months of filing activity with the reasons for each 8-K, and recent filings; insider pages total the open-market flow and fund pages show ten holdings.",
      "agent402-mcp 0.13.11 lists route_and_execute as `router.execute` (the old name still works), and its Docker images include every file the server loads.",
    ],
  },
  {
    date: "2026-10-08",
    title: "Decisions on the OpenAI wire, and two models behind every judgment",
    items: [
      "`/v1/judge` falls back to gpt-6-luna on the OpenAI Decisions wire when jev-latest is unavailable (a third backend followed on 2026-10-09). The answer shape is unchanged; it names the model that served, and fallbackFrom when the first was unavailable.",
      "`POST /v1/decisions` speaks OpenAI's Decisions wire: point an OpenAI SDK here and `decisions.create` works unchanged, paid per call, answered by gpt-6-luna with jev-latest as the fallback.",
      "The transcription examples use a new two-voice sample, so diarize:true shows two speakers, and the image, OCR, PDF and OpenAPI examples read this site's own sample files.",
    ],
  },
  {
    date: "2026-10-07",
    title: "New voices and speaker labels",
    items: [
      "`/api/tts` and `/api/tts-hd` move to new speech models: each of the ten voice names has its own voice, 21 more voices can be named directly, and all six formats (mp3, opus, aac, flac, wav, pcm) are served.",
      "Transcription takes diarize:true for speaker labels and word timestamps, on `/api/transcribe`, `/api/transcribe-pro` and the OpenAI transcription wire, at the same price and cap.",
      "`/api/tts` and `/api/tts-hd` are repriced for the new models; current prices are on /pricing and in every 402.",
      "Most published examples now fetch from agent402.tools and its own sample files, so they work the same for every buyer; the rest follow as their sample files go live.",
    ],
  },
  {
    date: "2026-10-06",
    title: "Claude Code pays from a wallet",
    items: [
      "The local proxy (agent402-openclaw 0.5.0, `npx agent402-openclaw proxy`) now answers the Anthropic Messages wire too: point Claude Code at it with `ANTHROPIC_BASE_URL` and each turn is paid from your wallet over x402, no key to buy.",
      "The metered Messages route no longer refuses a thinking budget that only collides with its output cap: the budget is clamped along with max_tokens, so Claude Code on Haiku works.",
    ],
  },
  {
    date: "2026-09-30",
    title: "Live payments view",
    items: [
      "live.agent402.tools shows x402 payments on Base and MPP payments on Tempo as they settle, one walker per payment, with sellers named from their public listings. It runs as its own read-only service.",
    ],
  },
  {
    date: "2026-09-30",
    title: "New Base sellers can be routed before they have settlement history",
    items: [
      "The router pays Base sellers with settlement history above the floor. A seller below it is now tried too, under a small per-call ceiling, only at the wallet its own live 402 names, and flagged unproven on the buyer's receipt. Solana has had the same tier since 2026-09-01.",
      "The index shows it: a Base verdict of settlement_required carries unprovenTier when the floor is the only thing in the way and the route's price is within the ceiling.",
      "When a seller's manifest cannot be read and the crawl falls back to its OpenAPI, `agents.json` or `llms.txt`, the seller record now names each file that gave nothing and why (fallbackErrors).",
      "/revenue: the MPP table shows outside dollars per rail. Base and Celo MPP payments settle as x402 USDC and are counted in the x402 table.",
    ],
  },
  {
    date: "2026-09-30",
    title: "Decide: a call-ready plan for any job, and a way to run it",
    items: [
      "`POST /api/decide` turns a task into a plan: which tools, from this catalog and from outside x402 sellers with a recently verified 402, in what order, with fallbacks and input params that validate against each tool's schema. Priced by depth (quick, plan, full); every tool in a plan says whether it is ours, and the ranking has no first-party term. See /decide.",
      "The fee comes back as an execution credit. `POST /api/decide/execute` runs the plan: our tools directly, outside steps bought from the seller on Base and resold at the seller's price plus a disclosed markup. Spend stops at the budget, fallbacks are tried in order, unspent money returns as a credit, and a run where no step succeeds is not charged.",
      "A parameter the plan could not take from the task is left as a <placeholder> for the agent to fill, and execute never sends a placeholder to a paid tool. Each written value is checked against the task before it is kept.",
      "Outside sellers whose inputs are all optional are now indexed with those inputs named, so a plan can fill them instead of calling the route empty.",
      "`decide.feedback` on the MCP connector (and `POST /api/decide/feedback`) records whether a step worked; it is free and feeds the ranking.",
    ],
  },
  {
    date: "2026-09-30",
    title: "Live transfers on /revenue, and tighter proof for the sellers the router pays",
    items: [
      "/revenue, `/api/revenue` and the chain pages read their recent transfers from the settlement ledger on every load, so a new settlement shows on the first refresh once the ledger has recorded it (it reads the chains every five minutes). Wallet balances still refresh hourly, and the page says so.",
      "The router counts a seller's buyers without the payers whose every payment was refunded, and an MPP seller on Tempo needs distinct outside payers as well as its transfers, the same kind of bar as Base. Transfers a seller sends itself and our own payments never count.",
      "A seller that takes the router's payment and then does not deliver is recorded as failing on that route, on Tempo as well as x402, and a later settled answer clears it.",
      "A Tempo payment's payer on sales and refund records is the sender the signature or the chain proves, never a name the client wrote. A push payment whose request is refused before it is served is recorded as owed, and cleared if the same payment is retried and served.",
      "Repeat disconnects past the forgiveness budget are held for review in the refund run instead of planned as ordinary refunds, and a settlement recovered through a backup facilitator frees the wallet's in-flight balance at once.",
      "Re-registering an origin re-checks its routes at once, then at most once every ten minutes; the answer says when the next re-check opens. `/api/selfcheck` serves a cached run to anyone and a fresh one at most every thirty minutes.",
    ],
  },
  {
    date: "2026-09-29",
    title: "Purchases from other sellers run inside the buyer's authorization, and the paid path has two observers",
    items: [
      "route-execute and seller-payability pay another seller for an EVM buyer only while the buyer's own authorization can still settle after that seller answers. With too little of the window left they answer 504 before paying anyone, and nothing is charged. A stock client's 300-second window always has room, and a payability check run in a shorter window says so in its flags.",
      "On the report products, a wallet's concurrent runs are admitted while its balance covers them together. A run the balance cannot also cover answers 429 before it starts, and nothing is charged.",
      "A paid call to another seller that gets no answer ends that request: route-execute tries no second seller for it and says so in its answer.",
      "Seller routes are judged one at a time: a route whose payment layer turns the router's payment away twice is set aside for a while, the seller's other routes stay routable, and a settled answer from the route brings it back. The seller dossier names a route that is set aside.",
      "Seller answers, 402 bodies and live-402 reads in the index decode the way Response.text() does, so JSON that opens with a byte-order mark parses.",
      "A Tempo pull credential names its sender by its signature: secp256k1, p256 and webAuthn, and access keys, including a new key authorized in the same transaction on its first use. Per-buyer bounds count that sender, and routes that pay another seller before settlement, or run long, accept a pull credential from a sender the signature or the chain proves.",
      "/status: the paid call path is observed every 5 minutes by an outside probe as well as by the GitHub heartbeat, and a failure either observer records stands until that same observer sees the path work again. The page reads from indexes, so it builds as quickly with years of history as with a month.",
      "The hosted connector's paid cut-off and task-cancel messages say that a charge which reached no answer is recorded as owed in the refund ledger and repaid after review.",
    ],
  },
  {
    date: "2026-09-28",
    title: "The 402 body carries the payment requirements",
    items: [
      "Every 402 from the paywall carries the same payment requirements in its JSON body as in the PAYMENT-REQUIRED header: x402Version, resource, accepts and extensions. A refused payment keeps its own explanation in the body beside them.",
      "agent402-mcp 0.13.5, agent402-openclaw 0.4.4 and agent402-client 0.8.9 report a refused payment by its reason.",
      "A paid call whose buyer disconnects before the answer is sent is not settled, within a daily allowance. A call priced above that allowance, a call once it is spent, and a call on a route whose effect outlives the answer (memory writes, attestations, feedback, and purchases from other sellers) settle as before, and the undelivered answer is recorded in the refund ledger and repaid after review.",
      "A Tempo credential whose transfer is already on chain is finalized before the call runs.",
      "Algorand on routes under one cent follows the facilitator's sponsored allowance: while the month's allowance is spent, those routes offer the other rails and `GET /api/rails` names the restriction. Routes of one cent and more keep Algorand throughout.",
      "Seller index: chains and pay-to addresses learned from a live 402 stay with the method that answered them, and a row with no read of its own is read first.",
      "The x402 leaderboard reads x402 v1 listings that name Base by its shorthand.",
      "deepseek/deepseek-v3.2 is served again.",
    ],
  },
  {
    date: "2026-09-24",
    title: "Integration and learn pages",
    items: [
      "The four Polymarket tools are retired. Each route answers 410 naming the nearest Kalshi tool: kalshi-markets for search and order books, kalshi-event for one market, kalshi-live-data for price history.",
      "New /integrations pages for every published package and /learn explainers for x402, HTTP 402, MPP and agent payments.",
      "/llms-full.txt lists every catalog route with its price.",
      "Tool pages now show parameters, example requests and responses, and related tools.",
      "Model gateway: gpt-6-luna is the nano default and leads the auto router's fast band, gpt-6-sol is on the pro tier, Claude Opus 5.5, Grok 4.5 to 4.7 and qwen3.8-max-prime are served with their own settings, and four DeepSeek models the upstream removes on 2026-09-28 are refused by name with a successor named.",
      "`/v1/images/generations` is served by FLUX.2 Pro, with GPT-5 Image Mini as the failover, ahead of Gemini 2.5 Flash Image's shutdown on 2026-10-02. The request and response are unchanged: one 1024x1024 PNG per call as inline base64.",
      "Fixed broken links on the FAQ and chain pages.",
      "Seller index: a route that is not in the seller's own manifest or OpenAPI must answer a live 402 at least every 7 days and leaves the listing when it answers 404 or 405 twice at least an hour apart; a 410 removes any route; re-registering re-checks every route. `/api/index?seller=` shows each route's declared, source and lastVerifiedAt.",
      "Lower prices on web search, news search, render, fed-funds, gas-estimate, edgar-company-lookup and sol-price (current prices on /pricing). Skill packs that use them follow.",
      "kalshi-markets and kalshi-event return yesBidSize and yesAskSize, the resting contracts at the best yes bid and ask. The source retires its liquidity figure on 2026-10-01 and it already reads zero on markets with a live book, so liquidityUsd is now null with a note saying why wherever the source does not publish one.",
    ],
  },
  {
    date: "2026-09-22",
    title: "Five explorer-backed tools retired, and token-risk reads its facts from keyless probes",
    items: [
      "contract-inspect, address-profile, token-info, token-holders and tx-inspect are retired. Each route answers 410 naming its replacement where there is one: contract-inspect to contract-source, address-profile to wallet-balance, token-info to token-metadata, tx-inspect to tx-receipt. token-holders names none, because nothing in the catalog reads a holder list for an arbitrary token.",
      "token-risk and token-risk-pro read every token fact from keyless probes instead: name, symbol, supply, holder count and the top holders with their share come from the token-security probe, the market from the deepest DEX pair that has the token as its base, and source verification from Sourcify. The advertised chains are now exactly the ones that probe serves, so celo is gone and bsc arrives.",
      "A token-security source that does not answer (a rate limit, an upstream error, a timeout) refuses 502 or 503 saying so, rather than a 422 telling the buyer to check an address that is correct. Nothing is charged either way.",
      "The `/api/chain/proxy` verb is gone with the tool it pointed at; chain-storage reads the same implementation slot by its key. Every other verb in the namespace still resolves.",
    ],
  },
  {
    date: "2026-09-21",
    title: "Typed judgments, a router that says who it is, and a leaderboard that reads the seller's own prices",
    items: [
      "`POST /v1/judge`: a typed judgment over supplied state, given as a choice from your named options with a probability for each, a position on levels you describe, or a yes/no as a probability. Model-backed, declared as such, input bounded by bytes so the worst case is knowable before the call.",
      "The router identifies itself on every paid call it makes to an outside seller: User-Agent Mozilla/5.0 (compatible; Agent402-Router/1.0; +https://agent402.tools/crawler) and X-Agent402-Via: router; /crawler documents both.",
      "A seller origin on a non-default port is accepted at x402 registration, MPP registration and MPP discovery, and the port is carried through every later fetch.",
      "Seller leaderboard: a transfer that matches a price the seller publishes counts as a settlement above the flat $0.75 ceiling, up to a $25 price-match ceiling; rows carry settlementsAbovePerCallCeiling and transfersSkippedOverCeiling, and `GET /api/leaderboard` takes `?limit=` and `?top=` as the same setting.",
      "priceKnown on every `/api/index` seller row, `/api/route` row and seller detail: whether the published price could be read as a number. priceUsd is unchanged.",
      "unit-convert accepts the other spelling of a unit (plural or singular, British spellings, spaces, the statute- prefix); an unknown unit is still a 400.",
      "Heading order fixed on /reports, /monitors, /quickstart and /transparency; /leaderboard no longer prints the same figure twice; about 6 KB of repeated nav style removed from every page.",
    ],
  },
  {
    date: "2026-09-20",
    title: "Equities on a licensed feed, five tools and a pack retired, credits sales paused",
    items: [
      "stock-quote and stock-history read a licensed feed (three US venues, aggregated per session): volume is reported as venueVolume, stock-history takes up to 250 sessions, and the 52-week high/low fields are gone. options-chain, premarket-quote, stock-dividends, earnings-calendar, dividend-calendar and the market-open skill pack are removed.",
      "Prepaid card credits are no longer sold; existing keys keep redeeming.",
      "Google's native generateContent wire on every gateway tier; `POST /v1/audio/transcriptions` (OpenAI transcription wire, multipart); service_tier \"priority\" on the pro and premium tiers.",
      "New tools: perp-dexs, perp-dex-markets and perp-dex-limits (Hyperliquid HIP-3 dexs); kalshi-live-data and kalshi-weather-index; edgar-13f-datasets and edgar-13f-dataset-head. sol-token-holders restored.",
      "CORS on the machine surfaces (`/api/`, `/v1/`, `/mcp`, `/.well-known/`, `/openapi.json`, `/llms.txt`) with the payment headers exposed; an under-funded buyer's 402 points at what its balance covers; input aliases for 20 more required parameter names.",
    ],
  },
  {
    date: "2026-09-18",
    title: "Settlement evidence read from the chain on every rail we pay on, an identity of our own, and a monthly view",
    items: [
      "Base settlement evidence now seeds its wallet list from our own crawl as well as public discovery registries, so a seller we indexed ourselves is measured too. The crawl is a seed, never evidence: the chain still decides what settled, and each wallet's volume counts only for the origins it is paid at.",
      "On Algorand, router candidates now come from our own index and proof from the chain (inbound USDC transfers to the payTo the seller advertises, self-transfers excluded). Every chain the router spends on now proves settlement from the chain.",
      "For sellers: the index detail view shows your own description and tags, so you can confirm an OpenAPI edit landed, and re-registering an origin re-reads its documents.",
      "An A2A AgentCard at `/.well-known/agent-card.json` and `/.well-known/agent.json`, checked by the same validator we sell as a tool; it declares HTTP+JSON, the transport this server runs.",
      `An ERC-8004 identity: agent ${ERC8004_AGENT_ID} on Base, owned by the wallet our 402s name as payTo, pointing at \`/.well-known/agent-registration.json\`, which lists every way to reach us.`,
      "/revenue adds a Monthly view beside Daily and Weekly, with distinct buyers counted once per month.",
    ],
  },
  {
    date: "2026-09-18",
    title: "Astra and Fable on premium, effort on the Messages wire, and a faster router",
    items: [
      "Paid routes stay up when a facilitator is unreachable at startup: they answer an error until it comes back instead of the service stopping.",
      "The premium tier admits openai/gpt-6-astra and anthropic/claude-fable-5.1 (1M context, reasoning mandatory).",
      "Messages wire: top-level effort (low to max) on Claude 4.7+, checked against the model's own effort list; a setting a model cannot honor is refused with the fix named rather than dropped silently.",
      "transcribe moves to a newer transcription model ahead of the old one's shutdown, with a 4-minute cap; the two tiers now differ only in cap and price.",
      "Settlement falls back to a second facilitator when the first refuses before broadcasting.",
      "`/api/route` answers from a candidate index instead of scanning every seller, with the same ranking, and the crawler reads every OpenAPI payment-annotation dialect.",
      "agent402-mcp 0.13.2, agent402-openclaw 0.4.3, elizaos-plugin-agent402 0.2.3 and agent402-agentkit 0.1.3.",
    ],
  },
  {
    date: "2026-09-02",
    title: "Typed 402s, tokenized assets and MPP on the edge",
    items: [
      "Every 402 now carries the answer's typed output schema on its first accept (accepts[0].outputSchema) as well as in the bazaar extension, and every kind of client still settles.",
      "Five tokenized real-world-asset tools: rwa-list, rwa-markets, rwa-asset, rwa-issuers and rwa-issuer, covering tokenized stocks, ETFs and commodities with onchain market data and their issuers.",
      "agent402-tollbooth 0.10.0: the edge build (Workers, Next.js edge, Deno, Bun) takes MPP too, with a WWW-Authenticate: Payment challenge beside the x402 quote.",
      "`/api/route` rows say whether the router will pay that seller now (routerDispatchEligible, routerDispatchReason, executeViaCallableNow), and a route's chains come from its live 402 even when the seller's manifest lags.",
      "Tempo subscriptions: a renewal that fails on a slow network retries in minutes, and a renewal whose send timed out is checked on the chain before anything is signed again, so a landed transfer is never charged twice.",
      "A refused MCP credential answers the spec's -32043. gpt-4.1-nano and the openai/o4 models retire ahead of their upstream dates (gpt-5.6-luna is the nano default, gpt-5-nano stays, gpt-5.6-terra joins premium), and `/v1/images/fast` fails over to gpt-5-image-mini.",
      "The Solana seller leaderboard updates incrementally, a deploy never spends on a report and then discards it, every skill pack runs every tool it advertises, and feed-watch reads the newest feed items.",
      "The daily paid canary now proves the Tempo subscription rail after a deploy.",
    ],
  },
  {
    date: "2026-08-26",
    title: "Why pay here, settle-actual for every buyer, and a client that routes",
    items: [
      "agent402-client 0.8.2: the User-Agent header now carries the package version and the test pins it to `package.json` so it cannot drift again (0.8.1 still sent 0.7.0). Contributed by epistemedeus (PR #985).",
      "agent402-client 0.8.1: route(task, { k, include, network }) ranks tools across the host's current x402/MPP index over the free `/api/route`, read-only and wallet-free, with executeVia tier hints for route-execute. Contributed by epistemedeus (PR #974).",
      "Why pay here: first-party differences, each linked to the surface that proves it (first at /why, now the #why section of the home page); the same points in `/llms.txt`, the MCP instructions, the README and the OpenClaw guide",
      "Metered gateway: credits and card buyers settle actual usage like upto buyers; agent402-openclaw 0.3.x pays upto when the wallet holds a Permit2 allowance (permit2-approve), proven daily by the canary's metered-upto leg; the quote is priced from the same object the handler serves",
      "Stellar facilitator: second and third Soroban RPC on transport failures, and a settle fallback",
      "Report inputs: XBRL operating-to-net bridge and verbatim filing excerpts in the dossier, 13F amendments folded, Schedule 13G holders, derivative Form 4s, token-security and DEX market probes in token risk, DNS posture and recursive SPF in domain audits, page bodies and a citation audit in research; professional article package with images sized for LinkedIn",
      "Wiki accuracy pass across 19 pages, generated from the live catalog and product tables",
    ],
  },
  {
    date: "2026-08-18",
    title: "Agentic Finance, the MPP leaderboard, and a tollbooth that settles from env",
    items: [
      "Positioned under Agentic Finance: /agentic-finance defines the category (DefinedTerm + FAQ structured data), /glossary is one canonical DefinedTermSet for the vocabulary (x402, MPP, 402, facilitator, EIP-3009, receipts, settlement, rails, dual-stack, PoW tier, SOR, tollbooth), and /blog/what-is-agentic-finance-aifi is the long form",
      "MPP leaderboard on /mpp-marketplace: verified MPP sellers ranked by inbound USDC.e transfers on Tempo to the recipient their live challenge names, read from the chain by us (window, rolling 7d/30d, distinct payers, volume; routable rows are the ones the router will pay). Machine-readable at `/api/mpp-index` and `/api/mpp-leaderboard`",
      "Smart Order Router pays MPP sellers on Tempo (chain-matched: an MPP/tempo buyer's payment funds a Tempo purchase), gated up front by that leaderboard and at pay time by on-chain proof",
      "Native MPP settlement on Tempo (tempo/charge via Tempo's relay) alongside the Base/Celo evm method; `TEMPO_CURRENCY` accepts a CSV of currencies",
      "agent402-tollbooth 0.8.0: the reverse-proxy CLI settles x402 AND MPP from env alone (`TOLLBOOTH_PAYTO` + `TOLLBOOTH_FACILITATOR_URL`); 0.7.0 added the x402: middleware mode that settles after the handler and MPP on the same 402",
      "agent402-client pays MPP sellers with a stock mppx fetch; every package and identity surface names both wires",
    ],
  },
  {
    date: "2026-07-24",
    title: "MPP dual-stack: every endpoint speaks two payment protocols",
    items: [
      "Every paid endpoint now answers MPP (Machine Payments Protocol, the IETF-track Payment HTTP auth scheme) alongside x402, from the same URL at the same price",
      "402 responses carry a WWW-Authenticate: Payment challenge (EIP-3009 USDC on Base and Celo); Authorization: Payment credentials settle identically to x402; settled responses return a signed Payment-Receipt",
      "Proven live daily: the paid canary buys over the native MPP wire on Base and Celo, receipts on-chain",
      "Listed on MPPScan; `/openapi.json` now serves MPP discovery metadata (per-operation offers + service info)",
      "MPP adoption is public at `/api/stats`: toolCallsServed.viaMPPWire",
      "HEAD requests on paid routes now return the same 402 challenges as GET",
      "Explainer: what-is-x402 now covers how x402 and MPP compare",
    ],
  },
  {
    date: "2026-07-23",
    title: "Smart Order Router: Algorand external settlement",
    items: [
      "`POST /api/route/execute` now settles on the buyer's chain: Algorand buyers are routed to proven AVM sellers and pay in USDC on Algorand",
      "Algorand payment validity windows are checked before execution, so slower tools can't strand a payment",
    ],
  },
  {
    date: "2026-07-21",
    title: "Smart Order Router: external execution",
    items: [
      "`POST /api/route/execute` can buy from external x402 sellers and resell the result: one payment in, result plus receipt out",
      "Only sellers with verified on-chain settlement history are eligible at launch; unhealthy sellers are never routed to (an unproven tier under a small ceiling followed on 2026-09-01 for Solana and 2026-09-30 for Base)",
    ],
  },
  {
    date: "2026-07-20",
    title: "On-chain intelligence tools + Celo rail",
    items: [
      "contract-inspect and address-profile: verified contract source, ABI, and address token/transaction profiles across major EVM chains (both retired 2026-09-22 with named replacements)",
      "USDC on Celo joins the accepted settlement rails",
    ],
  },
  {
    date: "2026-07-17",
    title: "More settlement rails: USDG on Robinhood Chain, USDC on Avalanche",
    items: [
      "USDG (Global Dollar) on Robinhood Chain accepted for every paid endpoint",
      "USDC on Avalanche accepted for every paid endpoint",
      "Every rail is exercised by a daily paid canary with real settlements",
    ],
  },
  {
    date: "2026-07-16",
    title: "Text-to-speech returns to the /v1 gateway",
    items: [
      "`/v1/audio/speech`: OpenAI TTS wire format, mp3/pcm output, 2k-character cap",
      "Served by a five-model failover chain: a provider outage never becomes the buyer's error",
      "OpenAI voice names map automatically; native voice ids listed on `/v1/models`",
    ],
  },
  {
    date: "2026-06-24",
    title: "LLM vision, structured output, and content moderation",
    items: [
      "Vision: send up to 2 image URLs to any LLM tier for screenshot analysis, chart reading and image Q&A",
      "Structured output: response_format with json_object or json_schema for schema-enforced JSON",
      "Content moderation: `/api/moderate` checks text for harmful content across 13 categories",
      "All guardrails enforced server-side: image count limits, schema size caps, data: URI blocking",
    ],
  },
  {
    date: "2026-06-24",
    title: "Full AI suite: TTS, STT, embeddings via x402",
    items: [
      "Text-to-speech: `/api/tts` and `/api/tts-hd`, with 10 voices and 6 audio formats",
      "Speech-to-text: `/api/transcribe` and `/api/transcribe-pro`, for URL-based audio input",
      "Embeddings: `/api/embed` and `/api/embed-large`, with 1536 or 3072 dimensions for RAG and search",
      "No API key needed: pay per call with USDC on Base, Solana, Polygon and Arbitrum (the rails at the time; the current list is `/api/rails`)",
      "Self-hosters: bring your own upstream key to run these for free",
    ],
  },
  {
    date: "2026-06-24",
    title: "Code execution sandbox: Python/JS via x402",
    items: [
      "Run Python or JavaScript in isolated cloud sandboxes: `/api/code-run` and `/api/code-run-pro`",
      "Returns stdout, stderr, expression result, and error traceback",
      "Pro tier: 60s timeout and 50k char code limit for longer computations",
      "Each call runs in a fresh, isolated VM; nothing persists between calls",
    ],
  },
  {
    date: "2026-06-24",
    title: "Image generation gateway: 3-tier GPT Image via x402",
    items: [
      "Generate images: `/api/image-gen`, `/api/image-gen-hd` and `/api/image-gen-premium`",
      "Text-to-image: no API key needed, pay per call, returns base64 PNG",
      "Three quality tiers from fast drafts to high-fidelity output",
    ],
  },
  {
    date: "2026-06-24",
    title: "LLM proxy gateway: 3-tier inference via x402",
    items: [
      "Chat completions: `/api/llm`, `/api/llm-pro` and `/api/llm-premium`",
      "OpenAI-format interface: no API key needed, pay per call",
      "Models at launch: GPT-4o-mini, GPT-4o, GPT-4.1, o3, o3-mini (the live list is `GET /v1/models`)",
    ],
  },
  {
    date: "2026-06-23",
    title: "Reliability improvements and observability",
    items: [
      "Per-tool analytics: every call now tracked with latency, cache, and error metrics",
      "Improved upstream reliability for finance and government data tools",
      "Automatic retry on transient network failures for market data endpoints",
    ],
  },
  {
    date: "2026-06-23",
    title: "Developer experience and SEO improvements",
    items: [
      "Proper caching headers on static and discovery routes for faster loads",
      "/health endpoint now reports tool count, uptime, and mode (it has since been trimmed to the tool count and build)",
      "Expanded sitemap with blog posts, adapter docs, and webhook pages",
      "Wiki and docs navigation updated with new developer resources",
    ],
  },
  {
    date: "2026-06-23",
    title: "Crypto-hash, string, and calendar kits: 15 new tools",
    items: [
      "Crypto-hash kit: PBKDF2, scrypt, HKDF, constant-time compare, CRC32/Adler32 checksums (several since retired; the live list is `/api/pricing`)",
      "String kit: Jaccard similarity, case conversion, fuzzy matching, character frequency, word wrap (several since retired; the live list is `/api/pricing`)",
      "Calendar kit: ISO week numbers, leap year check, Easter date, epoch conversion, day-of-year",
      "Google ADK adapter published: agent402-google-adk on npm",
    ],
  },
  {
    date: "2026-06-22",
    title: "Validation, encoding, and math kits: 15 new tools",
    items: [
      "Validation kit: phone formatting, XML validation, CSV linting, base detection, IPv6 expansion",
      "Encoding kit: Punycode, NATO phonetic, Soundex, binary-text, Braille conversion (several since retired; the live list is `/api/pricing`)",
      "Math kit: Roman numerals, Fibonacci, primality check, GCD/LCM, number base conversion (several since retired; the live list is `/api/pricing`)",
    ],
  },
  {
    date: "2026-06-21",
    title: "Decode-blob and trend-analysis skill packs",
    items: [
      "decode-blob skill pack: automatically detect and decode JWT, gzip, brotli, base64, or hex blobs",
      "trend-analysis skill pack: fetch data, summarize, smooth, detect trends, flag anomalies, benchmark",
      "Compression kit: 5 tools for gzip, brotli, and deflate compression/decompression",
      "Stats kit: 5 tools for summary statistics, correlation, regression, moving averages, and outlier detection",
    ],
  },
  {
    date: "2026-06-20",
    title: "Security-audit and structured-scrape skill packs",
    items: [
      "security-audit skill pack: 7-tool domain audit covering DNS, TLS, WHOIS, HTTP, headers, SPF, and `robots.txt`",
      "structured-scrape skill pack: render a page and extract structured data in one workflow",
      "HTML kit: 5 tools for extracting text, elements, links, tables, and headings from HTML",
    ],
  },
  {
    date: "2026-06-19",
    title: "x402 economy dashboard and leaderboard",
    items: [
      "/economy: daily x402 ecosystem volume, concentration, and network breakdown (now the economy section of /marketplace)",
      "/leaderboard: public on-chain ranking of x402 sellers by Base USDC settled volume",
      "`/api/leaderboard`: machine-readable seller rankings",
      "Smart Order Router (`/api/route`): rank healthy tools across the x402 ecosystem (the ranking order has grown since; each `/api/route` row names it)",
    ],
  },
  {
    date: "2026-06-18",
    title: "Docs hub, analytics dashboard, and caching",
    items: [
      "/docs: wiki content rendered on-site with sidebar navigation",
      "/analytics: live tool-level call counts, error rates, and latency percentiles (operator-only since 2026-10-01; public uptime is on /status)",
      "Server-side response caching with cache-hit headers for supported routes",
      "Idempotency support: Idempotency-Key header prevents double-charging on retries",
    ],
  },
  {
    date: "2026-06-17",
    title: "Tollbooth Cloud (since retired) and framework adapters",
    items: [
      "Tollbooth Cloud: hosted multi-site pay-per-crawl dashboard (retired; the self-hosted agent402-tollbooth replaces it)",
      "7 framework adapters on npm: OpenAI, Anthropic, Vercel AI SDK, LangChain, LlamaIndex, OpenAI Agents, AWS Strands",
      "agent402-client SDK: find() + call() with auto-payment",
    ],
  },
];

/** The dated groups the page and the feed render (read by scripts/test-changelog-parity.js). */
export const CHANGELOG_ENTRIES = ENTRIES;

// How an item written for every copy of this software opens, and what says
// whether that is on here. A visitor to a site where it is on reads "On this
// site,": whose settings they are is no use to them. Where it is off, and in
// CHANGELOG.md, the item keeps its own words. Not "On this site now": an entry
// describes the service on its date, and a later entry may have changed it.
const HERE = [
  ["On a server that sets `NEWSLETTER=on`,", newsletterOn],
  ["On a server that sets `WALLET_PAY_BUTTON=on`,", walletPayOn],
  ["On a server that sets `SELLER_ADS=on`,", sellerAdsForSale],
  ["On a server that sets `SELLER_ADS=on` and `SELLER_ADS_USDC=on`,", () => sellerAdsForSale() && sellerAdsUsdc()],
  ["On a server that sets `SELLER_ADS=on` and `SELLER_ADS_FREE_WEEKS=on`,", sellerAdsFreeWeeks],
  ["On a server that sets `SPONSORED_LISTINGS=on`,", sponsoredListingsEnabled],
  ["On a server that sets `HOME_MARKDOWN=on`,", homeMarkdownOn],
  ["On a server that sets `A2A_ENDPOINT=on`,", a2aEnabled],
  ["On a server that sets `BATCH_JOBS=on`,", batchJobsEnabled],
  ["On a server that sets `CONTRACTOR_REPORT=on`,", contractorReportEnabled],
  ["On a server that sets `CREDITS_LAST_ANSWER=on`,", lastAnswerOn],
  ["On a server that sets `CREDITS_SALES=on`,", creditsSalesEnabled],
  ["On a server with `CREDITS_SALES=on`,", creditsSalesEnabled],
];
/** An item as this server's pages and feed say it. */
export function itemHere(item) {
  for (const [words, on] of HERE) {
    const at = item.indexOf(words);
    if ((at === 0 || item.slice(0, at).match(/^[A-Z][A-Za-z ]*: $/)) && at >= 0) return on() ? `${item.slice(0, at)}On this site,${item.slice(at + words.length)}` : item;
  }
  return item;
}

/** The groups the page and the feed render now, in this server's words: an entry whose switch is off is left out. */
export function shownEntries() { return ENTRIES.filter((e) => typeof e.shownWhen !== "function" || e.shownWhen()).map((e) => ({ ...e, items: e.items.map(itemHere) })); }

export function changelogRss(baseUrl) {
  const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const items = shownEntries().map((e) =>
    `  <item>
    <title>${xmlEsc(e.title)}</title>
    <link>${baseUrl}/changelog</link>
    <guid isPermaLink="false">agent402-changelog-${e.date}</guid>
    <pubDate>${new Date(e.date + "T12:00:00Z").toUTCString()}</pubDate>
    <description>${xmlEsc(e.items.map((s) => s.trim().replace(/\.+$/, "")).join(". ") + ".")}</description>
  </item>`
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>Agent402 Changelog</title>
  <link>${baseUrl}/changelog</link>
  <description>Recent additions to Agent402: new tools, skill packs, framework adapters, and platform features.</description>
  <language>en</language>
  <atom:link href="${baseUrl}/changelog.xml" rel="self" type="application/rss+xml"/>
${items}
</channel>
</rss>`;
}

// /changelog shows the most recent entries; every older entry is on
// /changelog/archive, grouped by month, so no entry leaves the site.
export const CHANGELOG_RECENT = 30;
/** The entries /changelog shows and the ones /changelog/archive holds. */
export function changelogSplit() {
  const shown = shownEntries();
  return { recent: shown.slice(0, CHANGELOG_RECENT), older: shown.slice(CHANGELOG_RECENT) };
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (ym) => `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

// An item writes a route, a setting or a field in backticks, as CHANGELOG.md
// does: the page shows each span as code, never the backticks themselves.
// Backtick spans are code; a route or setting name left bare in an older item
// is set as code too (proseCodeHtml reads only the text outside code).
export const changelogItemHtml = (item) => proseCodeHtml(esc(item).replace(/`([^`\n]+)`/g, "<code>$1</code>"));

function entryHtml(entry, h) {
  const itemsHtml = entry.items.map((item) => `<li>${changelogItemHtml(item)}</li>`).join("\n              ");
  return `
          <div class="tl-entry">
            <div class="tl-dot"></div>
            <div class="tl-card">
              <span class="tl-date">${esc(entry.date)}</span>
              <${h}>${proseHtml(entry.title, esc)}</${h}>
              <ul>
              ${itemsHtml}
              </ul>
            </div>
          </div>`;
}

const CHANGELOG_CSS = `
.cl-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);}
.cl-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-2);}
.cl-desc{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-7);max-width:var(--measure);}
.cl-rss{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);text-decoration:none;display:inline-block;margin-bottom:var(--sp-6);}
.cl-rss:hover{text-decoration:underline;}
.cl-more{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:var(--sp-2) 0 0;}
.cl-months{display:flex;flex-wrap:wrap;gap:var(--sp-2) var(--sp-4h);list-style:none;padding:0;margin:0 0 var(--sp-6);font-family:var(--font-mono);font-size:var(--fs-sm);}
.cl-months a{color:var(--accent);white-space:nowrap;}
.cl-month{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:var(--sp-7) 0 var(--sp-4h);color:var(--ink);}
.timeline{position:relative;padding-left:var(--sp-6);}
.timeline::before{content:"";position:absolute;left:7px;top:0;bottom:0;width:1.5px;background:var(--hairline);}
.tl-entry{position:relative;margin-bottom:var(--sp-5);}
/* An entry off screen is not laid out until it nears the view (or a script
   measures it), so a long archive's first layout is the screen's entries, not
   all of them; the size it stands in at is remembered once it has been drawn. */
.tl-entry{content-visibility:auto;contain-intrinsic-size:auto calc(var(--sp-9) * 4);}
.tl-dot{position:absolute;left:-28px;top:8px;width:16px;height:16px;background:var(--accent);border:3px solid var(--paper);}
.tl-card{background:var(--card);border:1px solid var(--hairline);padding:var(--sp-4h) var(--sp-5);border-radius:var(--radius);}
.tl-date{display:inline-block;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-1);}
.tl-card h2,.tl-card h3{font-family:var(--font-body);font-size:var(--fs-lg);line-height:1.15;letter-spacing:-.02em;margin:var(--sp-1) 0 var(--sp-3);color:var(--ink);}
.tl-card h2{font-weight:700;}
.tl-card h3{font-weight:600;}
.tl-card ul{margin:0;padding-left:var(--sp-4h);color:var(--muted);font-size:var(--fs-base);line-height:1.55;}
.tl-card li{margin-bottom:var(--sp-1);}
.tl-card li:last-child{margin-bottom:0;}
.tl-card li code{font-size:var(--fs-code-inline);color:var(--ink);}
@media(max-width:600px){.tl-card{padding:var(--sp-4) var(--sp-4h);}}
`;

export function changelogPage(baseUrl) {
  const canonical = `${baseUrl}/changelog`;
  const title = "Changelog - what's new at Agent402";
  const description = "Recent additions to Agent402: new tools, skill packs, framework adapters, and platform features.";

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: title,
    description,
    url: canonical,
    isPartOf: { "@id": `${baseUrl}/#website` },
  };

  const { recent, older } = changelogSplit();
  const timelineHtml = recent.map((entry) => entryHtml(entry, "h2")).join("\n");
  const moreHtml = older.length
    ? `<p class="cl-more">These are the ${recent.length} most recent entries. The ${older.length} older ones, back to ${esc(older[older.length - 1].date)}, are in the <a href="/changelog/archive">changelog archive</a>.</p>`
    : "";

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Changelog", "/changelog"]]);
  const body = `<div class="cl-wrap">
  ${crumbs.nav}
  <section>
  <div class="cl-eyebrow">$ GET /changelog</div>
  <h1 class="ml-h1-display">Changelog</h1>
  <p class="cl-desc">${esc(description)} Each entry describes the service on its date; current prices are on <a href="/pricing">/pricing</a> and in every 402.</p>
  <a class="cl-rss" href="${baseUrl}/changelog.xml">RSS feed</a>
  </section>${newsletterFormHtml({ source: "changelog" })}
  <section>
  <div class="timeline">
${timelineHtml}
  </div>
  ${moreHtml}
  </section>
</div>
${newsletterScript()}${ledgerFooterCompact({ newsletter: false })}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/changelog", jsonLd: [jsonLd, crumbs.ld], extraCss: CHANGELOG_CSS, body });
}

/** Every entry older than the ones /changelog shows, by month, newest first. */
export function changelogArchivePage(baseUrl) {
  const canonical = `${baseUrl}/changelog/archive`;
  const title = "Changelog archive - Agent402";
  const description = "Every earlier Agent402 changelog entry, by month: tools, skill packs, framework adapters, and platform features.";
  const { older } = changelogSplit();
  const months = [];
  for (const e of older) {
    const ym = e.date.slice(0, 7);
    let m = months.find((x) => x.ym === ym);
    if (!m) months.push((m = { ym, entries: [] }));
    m.entries.push(e);
  }
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Changelog", "/changelog"], ["Archive", "/changelog/archive"]]);
  const monthNav = months.length > 1
    ? `<ul class="cl-months" aria-label="Months">${months.map((m) => `<li><a href="#m-${m.ym}">${monthName(m.ym)}</a></li>`).join("")}</ul>`
    : "";
  const sections = months.map((m) => `<section id="m-${m.ym}">
  <h2 class="cl-month">${monthName(m.ym)}</h2>
  <div class="timeline">
${m.entries.map((e) => entryHtml(e, "h3")).join("\n")}
  </div>
  </section>`).join("\n");
  const body = `<div class="cl-wrap">
  ${crumbs.nav}
  <section>
  <h1 class="ml-h1-display">Changelog archive</h1>
  <p class="cl-desc">${older.length ? `Every entry older than the ${CHANGELOG_RECENT} on <a href="/changelog">the changelog</a>, newest first. Each describes the service on its date; current prices are on <a href="/pricing">/pricing</a> and in every 402.` : `Every entry is on <a href="/changelog">the changelog</a>.`}</p>
  ${monthNav}
  </section>${newsletterFormHtml({ source: "changelog" })}
${sections}
</div>
${newsletterScript()}${ledgerFooterCompact({ newsletter: false })}`;
  const jsonLd = [{ "@context": "https://schema.org", "@type": "WebPage", name: title, description, url: canonical, isPartOf: { "@id": `${baseUrl}/#website` } }, crumbs.ld];
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/changelog", jsonLd, extraCss: CHANGELOG_CSS, body });
}
import { ERC8004_AGENT_ID } from "./tools/a2a-card.js";
