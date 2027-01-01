import { isHostedService, operatorIdentity } from "./operator-identity.js";
import { maxOf, minOf } from "./spread-safe.js";
import { jobNotices, NOTIFY_META, NOTIFY_RESULT_META, NOTIFY_EMAIL_META, NOTIFY_EMAIL_FIELD } from "./job-notify.js";
import { jobResultTicket, JOB_RESULT_BUSY_RETRY_SECONDS } from "./job-result-ceiling.js";
import { anyAdsShown, sponsoredOptOut } from "./sponsored-switch.js";
import { sponsoredToolSentence } from "./sponsored-listing-copy.js";
import { directoryEntries, directoryDescription, directoryInputSchema, directoryInstructions, searchDirectory, DIRECTORY_SEARCH_NAME, DIRECTORY_SERVER_NAME, DIRECTORY_SERVER_DESCRIPTION, DIRECTORY_DESCRIPTION_MAX } from "./claude-directory.js";
import { creditsDescription } from "./credits-description.js";
import { awsPresence } from "./aws-presence.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { readOnLargePath } from "./mcp-large-body.js";
import { frontDoorJson } from "./front-door.js";
import { MCP_REQ_PER_MIN, MCP_REQ_PER_HOUR, MCP_REFUSED_PAY_PER_MIN, MCP_REFUSED_PAY_PER_HOUR } from "./mcp-request-limits.js";
import { emptyWalletGuide } from "./next-step.js";
import { stripHiddenCharacters, quotedCallerText } from "./hidden-chars.js";
import { RAILS_PAREN, RAILS_OR, RAILS } from "./rails.js";
import { gatewayOfferPublic, gatewayOfferNetworkNames } from "./gateway-nanopayments.js";
import { inputDepthRefusal } from "./handler-input.js";
import { overlongUrlRefusal } from "./url-input-cap.js";
import { NOT_CHARGED, runAsRouteCall } from "./not-charged.js";
import { runAsCallerOf, provenCallerKeysOf } from "./dispatch-caller.js";
// The report/monitor ladder, DERIVED from the same tables that sell them.
// No cycle: report-tiers is a leaf over the kit tier tables, and neither
// checkout module imports this one.
import { reportLadderProse, agentReportPriceRange } from "./report-tiers.js";
import { HUMAN_PRODUCTS, humanCheckoutEnabled } from "./human-checkout.js";
import { MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
let _ladder = null;
const reportLadder = () => (_ladder ||= reportLadderProse({ humanProducts: HUMAN_PRODUCTS, monitorProducts: MONITOR_PRODUCTS }));
// A protocol error whose wire message starts "MCP error <code>: ", as SDK v1's
// McpError wrote it: every error answer the connector sends reads byte for byte
// as before on both protocol eras (clients key on the code and data).
class McpError extends ProtocolError {
  constructor(code, message, data) { super(code, `MCP error ${code}: ${message}`, data); }
}
// Remote MCP endpoint (Streamable HTTP) — makes Agent402 an installable
// connector: paste https://agent402.tools/mcp into Claude (Settings >
// Connectors), ChatGPT, or any MCP client that speaks streamable HTTP.
//
// This is the authless free tier. It runs in the same process as the tools and
// lists a FLAGSHIP set (PDF, macro series, weather, render, data, STT, memory) plus
// meta discovery tools. Pure-CPU tools still execute free via call_tool /
// find_tool; wallet-only flagships return paid-access setup pointing at the
// npm `agent402-mcp` server with a funded AGENT_KEY. Payment identity can't
// flow through a hosted authless connector, so paid execution stays on the
// stdio package by design.
//
// Protocol revisions: the MCP SDK v2 serves both eras from one server build.
// A request that carries the 2026-07-28 per-request envelope
// (_meta["io.modelcontextprotocol/protocolVersion"]) is served on the modern
// path (createMcpHandler, server/discover, no initialize); every other request
// (initialize and the 2025-era stateless calls after it, 2024-10-07 through
// 2025-11-25, including one whose envelope key names such a version) is served
// by a per-request Node transport exactly as before.
import { browserCrossSite, OWN_ORIGIN_ONLY_ERROR } from "./own-origin-only.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { Server, ProtocolError, ProtocolErrorCode as ErrorCode, createMcpHandler, isLegacyRequest, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport, toWebRequest } from "@modelcontextprotocol/node";
import { REPO_URL } from "./repo-link.js";
import { MCP_REGISTRY_NAMESPACE } from "./org-profiles.js";
import {
  MCP_PAYMENT_REQUIRED_CODE, MCP_PAYMENT_VERIFICATION_FAILED_CODE, MCP_RECEIPT_META, MCP_PAYMENT_REQUIRED_META, MCP_CREDENTIAL_META, credentialHeaderFromMeta, challengesFromHeader, receiptFromHeader, settleReceiptFromHeader, tempoSettleProof, credentialSignedUsd, challengeIdFromMeta,
  mcpBinaryResult,
} from "./mcp-mpp.js";
import {
  TASKS_EXTENSION, CLIENT_CAPABILITIES_META, TASK_INVALID_PARAMS, TASK_MISSING_CAPABILITY, TASK_INTERNAL_ERROR,
  mcpTasksEnabled, clientDeclaresTasks, createTaskStore, createTaskResult, detailedTask, taskAck, isTaskMethod, newRunKey, storedJsonResult,
} from "./mcp-tasks.js";
import { jobReadBudget, readHold, resultBytesOf, sendJson, storeSizeOf, provisionalBytesOf, JOB_READ_BUSY_RETRY_SECONDS } from "./job-read-budget.js";
import { SKILLS_EXTENSION, mcpSkillsEnabled, isSkillMethod, skillUriOf, buildSkillSet, handleSkillsRpc } from "./mcp-skills.js";
import { isExpensiveCompositeSlug, isLongRunningSlug } from "./composite-spend-guard.js";
import { registerProgressSink, throttledProgressWriter, progressView } from "./job-progress.js";
import { tempoEnabled, pushHashOf, tempoOfferedFor, tempoCurrencyPhrase } from "./mpp-tempo.js";
import { isIdentityBoundRoute } from "./payments.js";
import { paysThirdParty } from "./third-party-routes.js";
import { callPriceLabel, quotedFields } from "./quoted-from.js";
import { directoryChargedByUse } from "./directory-price.js";
import { mppFlagshipRows, mppFlagshipOffersPhrase } from "./mpp-flagship.js";
import { stripeEnabled } from "./mpp-stripe.js";
import { findTools, findRelatedSellers, closeNames } from "./find.js";
import { withFreePreviews, FREE_PREVIEW_NOTE } from "./seller-free-preview.js";
import { notOfferedHint } from "./find-scope.js";
import { searchSummary, searchCovers } from "./search-summary.js";
import { buildPlanSketch } from "./plan-sketch.js";
import { partialFields, clampFields } from "./partial-answer.js";
import { boundAnswer, withAnswerBound, mcpMaxAnswerBytes } from "./mcp-answer-bound.js";
import { routableSellerSummaries, sellerLookupBlock } from "./x402-index.js";
import { sellerHint } from "./seller-lookup.js";
import { sellerRowMarker, joinSellerNamesForServe, fencedSellerData, SELLER_DATA_LEAD } from "./listing-text.js";
import { withSellerNote as withSellerProvidedNote } from "./seller-note.js";
import { logSafe } from "./log-safe.js";
import { withoutPaymentRequired } from "./payment-required-body.js";
import { recordOptOut, recordedFields, requestNotice, searchNotice } from "./demand-notices.js";
import { FIND_WEAK_SCORE, searchMatched } from "./search-counts.js";
import { recordWish } from "./wish.js";
import { BOARD_POST_TOOL, BOARD_MINE_TOOL, BOARD_DATA_LEAD, boardToolListing } from "./request-board-mcp.js";
import { capturePostHogDiscovery, capturePostHogToolGone, toolGoneSourceOf } from "./posthog.js";
import { retiredEntryForSlug } from "./retired-tools.js";
import { rankBy as rankLeaderboard } from "./leaderboard.js";
import { SKILL_PACKS, PACK_PRICE_RANGE, buildPromptMessages, rankSkillPacks, PROMPT_ARG_MAX_CHARS, PROMPT_ARG_REFUSE_CHARS } from "./skills.js";
import { TYPICAL_PRICE_RANGE } from "./typical-price-range.js";
import { meteredFromPrice, meteredQuoteSentence, flatTiersLine } from "./metered-lead.js";
import { leadSentence, SUPPORT_LINE } from "./positioning.js";
import { receiptsServed, RECEIPT_HEADER, RECEIPT_URL_HEADER } from "./receipt-signing.js";
import { withFingerprints, fingerprintsDocument, FINGERPRINTS_SUBPATH } from "./mcp-fingerprints.js";
import { paidAnswerContractField, paidAnswerContractsSummary } from "./paid-answer-contract.js";
import { stockQuoteEnabled } from "./tools/stock-provider.js";

/** The `_meta` key a paid tools/call result carries the route's signed
 *  receipt under (src/receipt-signing.js): the compact JWS the paid HTTP
 *  answer carried, over that answer's bytes (a JSON result is those bytes
 *  parsed, so JSON.stringify(result) recomputes the digest). */
export const MCP_SIGNED_RECEIPT_META = "tools.agent402/receipt";
// The page a person opening the connector URL in a browser is sent to.
export const MCP_CONNECTOR_PAGE = "/docs/MCP-Connector";
const ACCEPTS_JSON_RANGES = new Set(["application/json", "application/*", "*/*"]);
/** The Accept value a 2025-era POST to /mcp is served under: a client that
 *  accepts JSON (no Accept, a wildcard, or application/json alone) is answered
 *  as one that names both types, since the answer is JSON either way. null
 *  leaves the header as sent (it names text/event-stream, or a type the
 *  endpoint does not answer with). */
export function lenientMcpAccept(value) {
  const text = Array.isArray(value) ? value.join(",") : typeof value === "string" ? value : "";
  const ranges = text.split(",").map((r) => r.split(";")[0].trim().toLowerCase()).filter(Boolean);
  if (ranges.includes("text/event-stream")) return null;
  if (ranges.length && !ranges.every((r) => ACCEPTS_JSON_RANGES.has(r))) return null;
  return "application/json, text/event-stream";
}

/** A settled paid result with the loopback answer's signed receipt in _meta.
 *  Never throws: a header that cannot be read leaves the result as it was. */
export function withSignedReceipt(out, r) {
  let jws = null, url = null;
  try {
    const ok200 = r && r.status === 200 && typeof r.headers?.get === "function";
    jws = ok200 ? r.headers.get(RECEIPT_HEADER) : null;
    url = ok200 ? r.headers.get(RECEIPT_URL_HEADER) : null;
  } catch { return out; }
  if (!out || typeof out !== "object" || Array.isArray(out) || out.isError) return out;
  const meta = out._meta && typeof out._meta === "object" ? out._meta : {};
  if (typeof jws === "string" && jws) return { ...out, _meta: { ...meta, [MCP_SIGNED_RECEIPT_META]: jws } };
  // A streamed answer's receipt is kept at the address its head named: the
  // result names it, where GET answers the same signed receipt.
  if (typeof url === "string" && /^https?:\/\/[^\s]+\/api\/receipt\/[A-Za-z0-9_.:%-]+$/.test(url)) return { ...out, _meta: { ...meta, [MCP_RECEIPT_URL_META]: url } };
  return out;
}
/**
 * A paid route's JSON answer as a connector task record keeps it: the
 * CallToolResult the blocking call answers (mcpJsonResult for a listed name,
 * else { slug, result } with the pretty text), with the answer kept once
 * (src/mcp-tasks.js storedJsonResult; tasks/get makes the text again).
 */
export function storedTaskJsonResult(slug, result, isNamed, receiptMeta = null) {
  const meta = receiptMeta ? { _meta: receiptMeta } : {};
  if (isNamed) {
    const out = mcpJsonResult(result, "");
    return storedJsonResult({ ...out, ...meta }, result && typeof result === "object" && !Array.isArray(result) ? "" : "result");
  }
  return storedJsonResult({ content: [{ type: "text", text: "" }], structuredContent: { slug, result }, ...meta }, "result");
}
// How long a finished call waits for the credits gate to say what it took. The
// debit lands before the answer ends while receipts are signed, else as it
// ends; a debit still being retried past this is not put in figures.
const CHARGE_WAIT_MS = 1_000;
/** The line a credits-paid answer ends with, from what the gate took
 *  (micro-dollars), or null when it has not said. No balance is stated: the
 *  sign-in page promises that a connected app cannot read it. */
export function creditsChargeLine(chargedMicro, baseUrl) {
  const page = `${baseUrl}/credits/account`;
  if (!Number.isFinite(chargedMicro)) return `Paid from your credits. The charge is on your balance page: ${page}`;
  return chargedMicro > 0 ? `Charged ${exactUsd(chargedMicro)} from your credits. Your balance: ${page}` : NOT_CHARGED;
}
/** A credits-paid result with that line as its last text block. The tool's own
 *  structuredContent is left as it was; only catalog.call's envelope (`envelope`)
 *  names the charge beside it, for a host that reads the fields alone. */
export function withCreditsCharge(out, line, { envelope = false } = {}) {
  return {
    ...out, content: [...out.content, { type: "text", text: line }],
    ...(envelope && out.structuredContent ? { structuredContent: { ...out.structuredContent, charge: line } } : {}),
  };
}
/** The `_meta` key a paid result whose answer was streamed names its kept
 *  receipt's address under (GET answers the signed receipt). */
export const MCP_RECEIPT_URL_META = "tools.agent402/receipt-url";
import { exactUsd, mediaOf, mayCancel } from "./credits-jobs.js";
import { packCoverageLines } from "./credits-coverage.js";
import { mppMethodsSummary, mppOfferGateClauseIfOffered } from "./mpp-offers.js";
import { decideUpgradeOffer } from "./tools/decide-kit.js";
import { networkFloorUsd, ROBINHOOD_CAIP2 } from "./network-floors.js";
import { needsAsyncOrWait } from "./slow-sync-window.js";
import { MCP_REQ_DEADLINE_MS, PAID_LOOPBACK_TIMEOUT_MS, isLongConnectorCall } from "./mcp-paid-wait.js";
import { PUSH_EXCEPTION } from "./tempo-push-debts.js";
import { publicPremiumClause as premiumClause, capDroppedSentence } from "./public-networks.js";
import { paidPriceUsd } from "./paid-price.js";
import { CREDITS_NOT_CHARGED_SENTENCE } from "./credits-key-intake.js";
import { creditsSalesEnabled, creditsKeyQualifier, creditsConnectorOn, CREDITS_CONNECTOR_PATH, noSignupSentence, creditsPayPhrase, keyOrWalletPhrase } from "./credits-sales.js";
import { connectorNextStep, waitInWords, freeModeServer } from "./next-step-copy.js";
import { frontDoorLead, cardPaySentence, FEATURED_TOOLS } from "./front-door-copy.js";
import { defaultPayerParagraph } from "./default-payer.js";
import { taskTableRows } from "./task-table.js";
import { attributionOf, notCallersInput, faultAdvice, toolErrorFields } from "./tool-error-fields.js";
import { noteConnectorAnswer } from "./blocking-domains.js";
import { faultAnswerText, redactSecrets } from "./tools/redact.js";
import { STOCK_SLUGS, stockNotOffered } from "./tools/stock-provider.js";
import { KALSHI_SLUGS, kalshiNotOffered } from "./kalshi-switch.js";
import { CONTRACTOR_REPORT_SLUGS } from "./contractor-report-switch.js";
import { COIN_ALERT_SLUGS } from "./coin-alert-switch.js";
import { FORM_INBOX_SLUGS } from "./form-inbox-switch.js";
import {
  FLAGSHIP_SLUGS,
  FLAGSHIP_MCP_NAMES,
  FORMER_FLAGSHIP_MCP_NAMES,
  PERSON_MCP_NAMES,
  PERSON_TOOL_COPY,
  ACCOUNT_MCP_NAMES,
  signedInInstructions,
  META_MCP_NAMES,
  MCP_CALL_ALIASES,
  resolveListedName,
  plainToolName,
  plainToolText,
  plainNamesHandler,
  PLAIN_TOOL_NAMES_VALUE,
  FLAGSHIP_OPEN_WORLD,
  FLAGSHIP_WRITERS,
  FLAGSHIP_OUTPUT_SCHEMAS,
  META_OUTPUT_SCHEMAS,
  mcpServerDescription,
  mcpShortDescription,
  MCP_SERVER_WEBSITE,
  mcpInstallHints,
  mcpInitializeInstructions,
  mcpTermsLine,
  clipToolDescription,
  listedDescription, humanTitle,
  mcpJsonResult,
  outputSchemaFromExample,
  toolInputBoundRefusal,
  MCP_MAX_TOOL_INPUT_ELEMENTS,
  ownMcpEnv,
} from "./mcp-flagship.js";
import {
  createLimiter,
  limiterKey,
  MAX_CALLS_PER_BURST,
  MAX_CALLS_PER_WINDOW,
} from "./rate-limit.js";
import { mcpPackageVersionFrom } from "./mcp-package-version.js";
import { decodePaymentResponseHeader } from "@x402/core/http";
import {
  readPaymentFromMeta, paymentSignatureHeader, paymentRequiredFromHeader,
  buildPaymentRequiredResult, buildInvalidPaymentResult, withPaymentResponse,
  buildSettlementPendingResult, buildSettlementUnprovenResult, buildPaidRouteFailedResult, isSettlementUndecided, jsonWithin,
} from "./mcp-x402.js";
import { maxHeaderSize } from "node:http";
import { mcpX402Entries, mcpX402PathOf, MCP_X402_PREFIX, isFixedPriceDef } from "./mcp-x402-routes.js";
import { decodesAsMppCredential, decodesAsX402Payment } from "./payment-attempt.js";
import { IDEM_INLINE_MAX_BYTES, KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE, KEYED_REPLAY_RULES_PATH } from "./idempotency-limits.js";
import { keptAnswerBytes } from "./idempotency.js";
import { openLoopbackCall, closeLoopbackCall, cutLoopbackCall, loopbackCallAccepted, openGrantHandle, noteDelivered, onceCallerDone } from "./mcp-loopback.js";
import { BASE_NO_GAS_SENTENCE } from "./base-no-gas.js";
import { ownNames, ownStrings, ownSiteWords, serveSellerRow } from "./own-copy.js";
import { responseOn } from "./response-events.js";
import { CATALOG_CHANGES_PATH } from "./catalog-changes.js";

/** True when a request header carries a prepaid credits key. */
const creditsKeyInHeaders = (headers) => {
  for (const v of Object.values(headers || {})) if (typeof v === "string" && /(?:^|[\s=])a402_[A-Za-z0-9_-]{16,80}\b/.test(v)) return true;
  return false;
};
/** What a credits key sent here is told: no key is read, and what reads one. */
const creditsKeyNotRead = (baseUrl) => `A credits key came with this request. Keys are not read at this address, so it paid for nothing and nothing was taken from it. To use it: run the agent402-mcp npm server with AGENT402_CREDITS_KEY set to it, or call the tool over HTTP with it as Authorization: Bearer${creditsConnectorOn() ? `. To pay from the same balance in an app with no key, connect ${baseUrl}${CREDITS_CONNECTOR_PATH} and sign in with the email it was bought with` : ""}.`;
/** Where a tool call on the connector carries its idempotency key, and where a
 *  result says an Idempotency-Key HEADER came with the request and was not read. */
export const IDEMPOTENCY_KEY_META = "org.agent402/idempotency-key";
export const IDEMPOTENCY_HEADER_META = "org.agent402/idempotency-key-header";
/** What a paid call sent with an Idempotency-Key header is told. The header
 *  belongs to the HTTP request, which one connection's client sends with every
 *  call and which a batch shares between calls, so it names no one call and is
 *  not read here; the call's own _meta key is. */
export const idempotencyHeaderNotRead = (baseUrl = "") => `An Idempotency-Key header came with this request. Tool calls here do not read that header, so a repeat of this call can be charged again. To get the first answer back instead, put a key of its own in the call's _meta["${IDEMPOTENCY_KEY_META}"] and repeat it with the same key and input within 10 minutes. The full rule: ${baseUrl}${KEYED_REPLAY_RULES_PATH}`;
/** A caller's idempotency key as a header carries it (trimmed), or undefined when nothing is left. */
// Read from both ends, one pass: the value can be a request header filled to
// the server's limit (the Idempotency-Key header a paid call is told was not
// read), and a pattern that looks for a run of blanks at the end starts over
// at every blank inside it (scripts/test-redos-request-headers.js).
const isKeyBlank = (c) => c === 9 || c === 10 || c === 13 || c === 32;
export const keyAsHeader = (v) => {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const s = String(v);
  let from = 0, to = s.length;
  while (from < to && isKeyBlank(s.charCodeAt(from))) from++;
  while (to > from && isKeyBlank(s.charCodeAt(to - 1))) to--;
  return s.slice(from, to) || undefined;
};
// The global parser's limit: a free tool's input through the connector
// stays under it unless the tool declares largeInput.
const MCP_FREE_BODY_MAX_KB = 100;
// serverInfo reports the agent402-mcp package version in the deployed build
// (mcp/package.json, which the image copies) with the server's build as
// semver build metadata: "0.13.32+build.abc1234", "+build.dev" with no commit.
// The MCP Registry lists that version once the package is published; the
// build names the deploy.
const MCP_PACKAGE_VERSION = mcpPackageVersionFrom(new URL("../mcp/package.json", import.meta.url));
const VERSION = `${MCP_PACKAGE_VERSION}+build.${(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || "dev").slice(0, 7)}`;

// The catalog.search and catalog.find additions while ads are on: the opt-out
// argument and the declared ad list (src/sponsored-listing.js).
const SPONSORED_INPUT = { type: "boolean", description: "false leaves ads out of the answer" };
const SPONSORED_ROW_SCHEMA = {
  type: "object",
  properties: {
    sponsored: { const: true },
    label: { type: "string" },
    sponsor: { type: "object", additionalProperties: true },
    disclosure: { type: "string" },
  },
  required: ["sponsored", "label", "disclosure", "sponsor"],
  additionalProperties: true,
};
function withSponsoredOutput(schema) {
  return { ...schema, properties: { ...schema.properties, sponsored: { type: "array", items: SPONSORED_ROW_SCHEMA, description: "Ads: separate from results, never ranked in them" }, sponsoredPolicy: { type: "string" } } };
}
// A caller-written name echoed in a refusal: quoted as a JSON string (so a
// quote in it cannot close the quote and continue as the server's own
// sentence), hidden characters removed and the length bounded.
const quotedEcho = (v, max = 80) => quotedCallerText(v, max);
// /api/find's words for the same hand-off (markWeakMatches, src/find.js).
const ROUTE_ACROSS_HINT = "none of these results does this task; an indexed seller does - call routeAcross";
const WISH_HINT_TEXT = "Nothing matched well? Tell us what you needed via POST /api/wish - we cluster demand and build what keeps coming up.";

// Per-IP sliding-window rate limit for tool executions (search/info are free).
// Generous enough for real use of $0.001-grade CPU tools, tight enough that
// the free tier can't be farmed as infrastructure. Limiter implementation +
// policy live in src/rate-limit.js so the direct-HTTP PoW redemption path
// applies the same quota.
const mcpLimiter = createLimiter("mcp");
// The limiter above divides its budget among the replicas (src/rate-limit.js
// perReplica): the figure a client is told is the service-wide one, so the
// copy says so rather than quoting it as a per-replica allowance.
const RATE_LIMIT_COPY = `${MAX_CALLS_PER_BURST}/min, ${MAX_CALLS_PER_WINDOW}/hour per client, shared across replicas`;
// The same figures as a person reads them in a refusal.
const RATE_LIMIT_WORDS = `${MAX_CALLS_PER_BURST} call${MAX_CALLS_PER_BURST === 1 ? "" : "s"} a minute, ${MAX_CALLS_PER_WINDOW} an hour from one address`;
const RATE_LIMIT_ACCOUNT_WORDS = `${MAX_CALLS_PER_BURST} call${MAX_CALLS_PER_BURST === 1 ? "" : "s"} a minute, ${MAX_CALLS_PER_WINDOW} an hour for one signed-in account`;

// Adoption telemetry: every session's initialize names its client. In memory
// since boot, one map for every mount, read on the operator surface only
// (the names are caller-chosen strings, so they never ride a public answer).
const mcpClients = new Map(); // "name@version" -> initialize count since boot
/** The clients seen since boot, most frequent first (operator surface). */
export function mcpClientsSeenSinceBoot(limit = 20) {
  return Object.fromEntries([...mcpClients].sort((a, b) => b[1] - a[1]).slice(0, limit));
}

// Outer transport guards (audit R-11). The tool limiter above only fires INSIDE
// call_tool; a flood of initialize/discovery/malformed POSTs would otherwise
// allocate a server + transport per request before any tool limit applies.
// These bound raw POST volume BEFORE server creation:
//   - a per-IP request cap on its OWN bucket, deliberately more generous than
//     the tool limiter so a legit session (one initialize + many tool calls)
//     is never throttled by it;
//   - a global in-flight transport semaphore capping concurrent allocation;
//   - a per-request deadline so a stalled request can't pin a transport.
// All env-tunable; defaults are generous for real clients, tight against floods.
// The request figures live in src/mcp-request-limits.js, which the pages read.
const mcpReqLimiter = createLimiter("mcp-transport", { perMin: MCP_REQ_PER_MIN, perHour: MCP_REQ_PER_HOUR });
// A paying call meets no request count here, as a paid call to an HTTP route
// meets none. A tools/call that goes to a paywall with a way to pay (a
// plausible payment in its _meta, or a connector grant on a paid tool:
// payingCallOf) is not counted on the bucket above. What it is counted on is
// decided by its outcome: nothing when the route's gates took the payment
// (the server's own word, loopbackCallAccepted), and one hit on THIS bucket
// when they did not (paymentRefused: it did not verify, the wallet or the
// balance did not cover it, it was used before, the user's own cap stopped
// it, the input was refused before any payment was read) or the call never
// reached a paywall. Past this bucket such a call is answered 429 before
// anything is built, so calls that carry a payment and do not pay are
// bounded per caller, and a payment that is taken is never counted.
const mcpRefusedPayLimiter = createLimiter("mcp-refused-payment", { perMin: MCP_REFUSED_PAY_PER_MIN, perHour: MCP_REFUSED_PAY_PER_HOUR });
/** The connector's three per-caller limiters, for a sibling endpoint over the
 *  same tools (src/a2a-http.js): one caller has one budget across both. */
export const CONNECTOR_LIMITERS = Object.freeze({ freeTool: mcpLimiter, request: mcpReqLimiter, refusedPayment: mcpRefusedPayLimiter });
// How long a fixed-price PaymentRequired (a twin's first ask, a free tool's
// offer at its limit) is reused: it changes only with a price or a rail
// restored at runtime. At most OFFER_CACHE_MAX routes are kept.
const OFFER_CACHE_TTL_MS = 30_000;
const OFFER_CACHE_MAX = 256;
const refusedPayLimitText = (path, retryAfterSeconds, account = false) => `Too many calls to ${path} ${account ? "for this signed-in account" : "from this address"} whose payment was refused; the limit resets in ${waitInWords(retryAfterSeconds)}. A call whose payment is taken is not counted.`;
const reqLimitText = (path, retryAfterSeconds, account = false) => `Too many requests to ${path} ${account ? "for this signed-in account" : "from this address"}; the limit resets in ${waitInWords(retryAfterSeconds)}.`;
// The key every connector limiter counts a request on. A request signed in
// through the connector sign-in (a credits grant, src/mcp-oauth.js) is counted
// per account, the credits balance the grant pays from, so the people of an
// app whose calls leave from a few shared addresses do not spend each other's
// budget; every other request is counted per address (limiterKey: an IPv6
// caller is its /64). An account bucket has the same figures one address has,
// on the same limiter, and the "acct:" prefix never equals an address key.
export function connectorLimitKey(ip, grant = null) {
  const account = grant && typeof grant === "object" && typeof grant.keyId === "string" && grant.keyId ? grant.keyId : null;
  return account ? `acct:${account}` : limiterKey(String(ip ?? "?"));
}
const isAccountLimitKey = (k) => typeof k === "string" && k.startsWith("acct:");
const MCP_MAX_CONCURRENT = Number(process.env.AGENT402_MCP_MAX_CONCURRENT) || 64;
// A request with a paying call (payingCallOf) does not wait behind that
// ceiling: unpaid floods fill it, and a paid call to an HTTP route meets no
// such ceiling either (the load gate protects every priced route). What
// bounds it instead:
//   - per caller, the calls that carry a payment and are still unproven
//     (their gates have not taken it yet) are held to the room left in the
//     caller's refused-payment count, so one caller's junk in flight is
//     never more than its refused payments could be; a call leaves that
//     number the moment its payment is taken, so a buyer's long paid runs
//     hold none of it;
//   - a ceiling of its own on such requests in flight, for memory.
// Past either the answer is 503 with a short Retry-After: nothing refused,
// nothing counted, nothing charged.
const MCP_PAYING_MAX_CONCURRENT = Number(process.env.AGENT402_MCP_PAYING_MAX_CONCURRENT) || MCP_MAX_CONCURRENT * 8;
const PAYING_BUSY_RETRY_SECONDS = 5;
let mcpPayingInFlight = 0;
const unprovenByKey = new Map(); // limiter key -> calls carrying a payment not yet taken
// After the deadline fires (or the client disconnects) we abort + close the
// transport, then wait up to this long for the underlying handler to actually
// terminate before releasing its in-flight slot (audit F14). Bounds a wedged
// handler so it can't hold a slot forever.
const MCP_DRAIN_MS = Number(process.env.AGENT402_MCP_DRAIN_MS) || 5_000;
// A blocking paid call's loopback ends PAID_LOOPBACK_TIMEOUT_MS after it
// starts, before the request deadline MCP_REQ_DEADLINE_MS (src/mcp-paid-wait.js,
// which /tools reads for Works on phone).
// What a caller is told when a PAID call was cut off on this connector. When
// the connector stops waiting it closes its loopback request, and a paid
// request whose connection closes before the first response byte is not
// settled while it holds a hang-up forgiveness ticket
// (src/hangup-settlement.js); a handler that had not started never runs.
// Without a ticket (the budget is spent), or for a close that lands while
// the settle call itself is in flight, the charge goes through and is
// recorded as owed and refunded after review. The connector cannot tell which happened at
// the moment it gives up, so "not charged" would not be a promise it can keep.
export const PAID_CUTOFF_TEXT = "The call may still have completed and been charged. If it was, the charge is recorded as owed in our refund ledger and repaid after review. Check any payment by its settlement transaction, free, at GET /api/refunds/lookup?tx=<hash>: it answers whether a refund is recorded and, once sent, our refund transaction. Do not retry blindly: a retry is a new paid call.";
export const UNPAID_CUTOFF_TEXT = "No payment was presented, so there was nothing to charge.";
/** The clause every connector "not charged" line carries: a Tempo push
 *  transfer is final before the call and a failure on it is booked as owed.
 *  Shared with the HTTP sync windows (src/tempo-push-debts.js). */
export { PUSH_EXCEPTION };
// The RFC 9457 members of a 402 problem document, and nothing else. A paywall
// 402 body also carries the full PaymentRequired offer (it mirrors the
// PAYMENT-REQUIRED header, src/payment-required-body.js); the error data, the
// soft-ask _meta and a task record carry the problem only, and the offer
// reaches an MPP client through the challenges beside it. A plain unpaid 402
// has no `type`, so it is not a problem document.
const PROBLEM_MEMBERS = Object.freeze(["type", "title", "status", "detail", "hint", "details", "instance"]);
export function problemOf(j) {
  if (!j || typeof j !== "object" || Array.isArray(j) || typeof j.type !== "string") return undefined;
  const out = {};
  for (const k of PROBLEM_MEMBERS) if (j[k] !== undefined) out[k] = j[k];
  return out;
}

/** The text of an error this connector answers with: a configured secret
 *  value or a credential-bearing URL it quotes (an upstream echo, a database
 *  driver's connection string) is scrubbed BEFORE the cut, so a cut never
 *  splits a secret past the scrubber; the rest of the reason stays readable.
 *  With no `max` the whole scrubbed text is kept.
 *  The HTTP route binder answers the same scrubbed text. */
export function mcpErrorText(err, max = undefined) {
  const raw = err && typeof err === "object" && "message" in err ? err.message : err;
  return redactSecrets(String(raw ?? "")).slice(0, max);
}

/** The text an ANSWER carries for `err`: mcpErrorText's scrubbed text, and
 *  for a fault (no status, or 5xx) the HTTP path's rule on top: words that
 *  hold internal detail (a path, a frame, an internal host, a statement, a
 *  setting's name) answer the fixed FAULT_TEXT (src/tools/redact.js
 *  faultAnswerText), read whole before the cut. A log line keeps
 *  mcpErrorText's full words. */
export function mcpAnswerText(err, max = undefined) {
  const text = mcpErrorText(err);
  const status = err && typeof err === "object" ? Number(err.statusCode) || 500 : 500;
  return (status >= 500 ? faultAnswerText(text) : text).slice(0, max);
}

const GATE_ACCEPTED = new WeakSet(); // loopback answers to calls whose payment the route's gates accepted
/** What a 409 says of the money, or "". The paywall answers 409 to a payment (or
 *  an Idempotency-Key) an earlier call carries: that call may have taken it, or
 *  may yet, so neither "charged" nor "not charged" is known. A 409 of the tool
 *  itself comes after the gates accepted this call's payment, and is not
 *  charged like any other 4xx. `check`: where the buyer can see it. */
export function paymentInUseText(r, check = "the paying wallet") {
  return Number(r?.status) === 409 && r.json?.charged !== true && !GATE_ACCEPTED.has(r)
    ? `whether a payment was taken is not known here, because an earlier call may have used it. Check ${check} before paying for this call again` : "";
}

/** The tool-result text for a call this connector stopped waiting on.
 *  `paid` = a payment credential rode along on the call; only without one is
 *  "nothing was charged" certain. */
export function connectorCutoffText({ label, seconds, paid, route = null, error = null }) {
  // The unpaid text's "nothing to charge" holds only because no credential
  // was presented; a paid cut-off never says it.
  const money = paid ? PAID_CUTOFF_TEXT : UNPAID_CUTOFF_TEXT;
  const where = route ? `${route} over HTTP` : "the tool's HTTP route directly";
  if (error != null) return `${label}: the call could not be completed (${mcpAnswerText(error, 120)}). ${money}${paid ? "" : " Retry shortly."}`;
  return `${label}: the call did not finish within ${seconds}s on this connector and the connector stopped waiting. ${money} ${paid ? "For long calls, use" : "Retry, or call"} ${where}, which has no connector deadline.`;
}
// How long a task-eligible composite may run before we answer with a task
// handle instead of blocking. Sized well under MCP_REQ_DEADLINE_MS so the
// synchronous answer always fits, and well over the time a paywall needs to
// decide a 402 (which is settled before the handler runs).
const TASK_GATE_MS = Number(process.env.AGENT402_MCP_TASK_GATE_MS) || 8_000;
/** tasks/get _meta key for a task's progress view (src/job-progress.js). */
export const TASK_PROGRESS_META = "org.agent402/progress";
let mcpInFlight = 0;

/** The largest MPP credential a call can carry plausibly: it is replayed to
 *  the MPP gate as its Authorization header, and the gate's HTTP parser takes
 *  no header block past this, so a larger one could never be verified. */
export const MPP_CREDENTIAL_MAX_BYTES = maxHeaderSize;

/** True when a call's _meta holds a PLAUSIBLE payment, read the way the HTTP
 *  limiters read a payment header (src/payment-attempt.js, the rule
 *  looksLikePayment applies): an MPP credential that decodes, no larger than
 *  MPP_CREDENTIAL_MAX_BYTES, or an x402
 *  payment the reader accepts whose network this server offers. When an MPP
 *  credential rides along it alone decides (the dispatch uses MPP then).
 *  Shape, not validity: the paywall verifies. Never throws. */
export function metaCarriesPayment(meta) {
  try {
    if (!meta || typeof meta !== "object") return false;
    // Its size first: nothing past the gate's header limit is serialized or decoded.
    const rawCred = meta[MCP_CREDENTIAL_META];
    if (rawCred && (typeof rawCred === "string" ? rawCred.length > MPP_CREDENTIAL_MAX_BYTES : !jsonWithin(rawCred, MPP_CREDENTIAL_MAX_BYTES))) return false;
    const cred = credentialHeaderFromMeta(meta);
    if (cred) return cred.length <= MPP_CREDENTIAL_MAX_BYTES && decodesAsMppCredential(cred);
    const read = readPaymentFromMeta(meta);
    return read.ok === true && !!read.payment && decodesAsX402Payment(paymentSignatureHeader(read.payment));
  } catch { return false; }
}

/** True for a tools/call whose _meta carries a plausible payment
 *  (metaCarriesPayment). Shape only: which count a call meets is decided by
 *  payingCallOf (where it goes) and paymentRefused (how it ended). Never throws. */
export function carriesPayment(body) {
  try {
    if (!body || typeof body !== "object" || body.method !== "tools/call") return false;
    return metaCarriesPayment(body.params?._meta);
  } catch { return false; }
}

/** True when a replay's answer says its call did not pay: the route's gates
 *  never took a payment for it (`accepted`: loopbackCallAccepted, the
 *  server's word that the call passed every gate with a verified x402
 *  payment, an MPP credential or a credits hold) and the answer is a 4xx (the
 *  paywall's 401 or 402, an authorization already used, the
 *  refused-credential 429, a wallet or balance that does not cover it, a cap
 *  the user set, an input refused before any payment was read). Not counted:
 *  a call the gates accepted, whatever its handler then answered; an answer
 *  under 400 (served, a kept answer, a held credit); a 5xx or no answer
 *  (ours); a body that says the payment was charged; a 402 whose settlement
 *  is undecided or failed after the payment verified (the payment was good;
 *  src/gateway-settle-breaker.js counts those). `r` is the loopback's answer
 *  ({ status, headers, json }). Never throws. */
export function paymentRefused(r, accepted = false) {
  if (accepted === true && r && typeof r === "object") GATE_ACCEPTED.add(r);
  try {
    if (accepted === true) return false;
    const status = Number(r?.status);
    if (!(status >= 400 && status < 500)) return false;
    const body = r?.json && typeof r.json === "object" ? r.json : {};
    if (body.charged === true) return false;
    if (status !== 402) return true;
    let settle = null;
    try { const h = r.headers?.get?.("payment-response"); settle = h ? decodePaymentResponseHeader(String(h).trim()) : null; } catch { settle = null; }
    if (isSettlementUndecided(body, settle)) return false;
    if (settle && typeof settle === "object" && settle.success === false) return false;
    if (!settle && !r.headers?.get?.("payment-required") && body.error === "settlement_failed") return false;
    return true;
  } catch { return true; }
}

/**
 * Mount the MCP endpoint on the express app.
 * `catalog` is the CATALOG map (route -> tool def), `opts.isComputePayable`
 * decides the free set. `opts.onServed(slug, { latencyMs, errored })` feeds
 * both the stats counters and the analytics dashboard with full per-call meta
 * for the free path. `opts.onPaidCutoff(slug, { statusCode, errorMessage,
 * latencyMs, heartbeatToken })` books the one paid outcome no route sees: a
 * loopback that returned no answer (timed out, failed, or a task run that
 * was aborted); every answered paid call is booked by the route it reached.
 */
// `path` + `profile` (2026-09-10): a SECOND mount of the same connector at
// another path, serving ONE product. `profile = { serverName, instructions,
// flagshipSlugs, mcpNames, metaTools:false }` lists only those tools (with
// payment.info and server.describe), hides the catalog meta tools, and names
// the server; the catalog passed in is already filtered to the product. Built
// for directory listings whose bar is "one hosted MCP URL, one job, unpaid
// calls 402" and which refuse the full catalog as a tool dump.
let sharedTaskStore = null;
/** Test seam: how many task stores this process holds (must be at most one). */
/** The headers the SDK's era classification reads, on a body-less Request:
 *  isLegacyRequest(probe, parsedBody) classifies from the parsed body and
 *  these headers and reads nothing else, so the request body is never
 *  re-serialized for a 2025-era call. */
const ERA_HEADERS = ["content-type", "mcp-protocol-version", "mcp-method", "mcp-name"];
/** True when the body's per-request envelope claim names a 2025-era version
 *  the 2025 transport serves (SUPPORTED_PROTOCOL_VERSIONS) and no 2026-07-28
 *  MCP-Protocol-Version header contradicts it. The SDK's classifier sends any
 *  envelope claim to the modern handler, which serves 2026-07-28 only and
 *  refuses such a claim as an unsupported version, so these requests are
 *  routed to the 2025-era transport, the path their version names. A claim
 *  naming a version neither path serves keeps the modern handler's refusal. */
export function legacyEnvelopeClaim(req) {
  const body = req?.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const meta = body.params?._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || !Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY)) return false;
  const claim = meta[PROTOCOL_VERSION_META_KEY];
  if (typeof claim !== "string" || !SUPPORTED_PROTOCOL_VERSIONS.includes(claim)) return false;
  const header = req.headers?.["mcp-protocol-version"];
  return typeof header !== "string" || header.trim() < MODERN_PROTOCOL_VERSION;
}
/** The last protocol revision with JSON-RPC batching: 2025-06-18 removed it. */
export const LAST_BATCH_PROTOCOL_VERSION = "2025-03-26";
export const BATCH_REFUSED_MESSAGE = `Invalid Request: JSON-RPC batches are not supported after protocol version ${LAST_BATCH_PROTOCOL_VERSION}; send one message per request`;
/** null, or the JSON-RPC error a batch (an array body) is answered with when
 *  the request's revision has no batching. The revision is the
 *  MCP-Protocol-Version header, else the protocolVersion an initialize in the
 *  batch asks for; a request naming neither is 2025-03-26 (what the spec has
 *  a server assume with no header) and keeps its batch. A version this
 *  transport does not serve negotiates to a later revision, so it is refused
 *  too. The refusal is the transport's own shape for an invalid request
 *  (400, -32600, id null), and the message never echoes the caller's value. */
export function batchProtocolRefusal(req) {
  const body = req?.body;
  if (!Array.isArray(body)) return null;
  const header = req.headers?.["mcp-protocol-version"];
  let version = typeof header === "string" && header.trim() ? header.trim() : null;
  if (!version) {
    const init = body.find((m) => m && typeof m === "object" && m.method === "initialize");
    const asked = init?.params?.protocolVersion;
    if (typeof asked === "string" && asked.trim()) version = asked.trim();
  }
  if (!version || (SUPPORTED_PROTOCOL_VERSIONS.includes(version) && version <= LAST_BATCH_PROTOCOL_VERSION)) return null;
  return { jsonrpc: "2.0", error: { code: -32600, message: BATCH_REFUSED_MESSAGE }, id: null };
}
export function eraProbeOf(req) {
  const headers = new Headers();
  for (const h of ERA_HEADERS) {
    const v = req.headers?.[h];
    if (typeof v === "string") { try { headers.set(h, v); } catch { /* an unsendable value classifies as absent */ } }
  }
  return new Request("http://mcp.invalid/", { method: "POST", headers });
}

/** Writes a web-standard Response from the 2026-07-28 handler to Express. A
 *  JSON answer is read whole first, then written in one go unless the request
 *  was aborted or answered meanwhile (the deadline writes its own result); an
 *  event stream (subscriptions/listen) is piped until it ends or the request
 *  is aborted. */
export async function writeWebResponse(res, response, signal) {
  const isStream = /^text\/event-stream/i.test(response.headers.get("content-type") || "");
  const writeHead = () => {
    res.status(response.status);
    for (const [k, v] of response.headers) res.setHeader(k, v);
  };
  if (!response.body) {
    if (!res.headersSent && !signal.aborted) { writeHead(); res.end(); }
    return;
  }
  if (!isStream) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (res.headersSent || signal.aborted) return;
    writeHead();
    res.end(buf);
    return;
  }
  if (res.headersSent || signal.aborted) { try { await response.body.cancel(); } catch { /* already closed */ } return; }
  writeHead();
  res.flushHeaders?.();
  const reader = response.body.getReader();
  const stop = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      if (value && !res.write(value)) await new Promise((r) => { res.once("drain", r); signal.addEventListener("abort", r, { once: true }); });
    }
  } catch { /* the stream was canceled */ } finally {
    signal.removeEventListener("abort", stop);
    if (!res.writableEnded) res.end();
  }
}

export function _sharedTaskStoreForTest() { return sharedTaskStore; }
/** The MPP methods the hosted connector can settle a paid tool call with. */
export function mcpPaymentMethods() {
  return {
    evm: { intents: ["charge"] },
    ...(tempoEnabled() ? { tempo: { intents: ["charge"] } } : {}),
    ...(stripeEnabled() ? { stripe: { intents: ["charge"] } } : {}),
  };
}

// MCP Server Card (experimental extension, SEP-2127): the static document a
// client or directory reads before it connects. Built from the values the
// connector reports at initialize (serverInfo version and title, the wires,
// the endpoint), so the card and the live server cannot disagree. The card
// lists no primitives by design; the tool count rides in our own _meta key.
// The extension publishes no schema document yet (its announced v1 URL
// answered 404), and a validator that fetches $schema fails on one that does
// not resolve, so the card names none until a published URL resolves; set
// this to that URL then (scripts/test-canonical-host.js).
export const SERVER_CARD_SCHEMA = null;
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";
export const SERVER_CARD_META_KEY = "tools.agent402/catalog";
// The per-request revision /mcp serves beside the 2025-era ones the SDK lists
// (SUPPORTED_PROTOCOL_VERSIONS, negotiated at initialize).
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
// The cache fields the 2026-07-28 revision requires on its cacheable results
// (`ttlMs`, `cacheScope`): the four list results, resources/read and
// server/discover. Stated here per operation so the values are this server's
// decision and not a library default. `private`: a listing can differ by the
// request's authorization (a connector grant, a profile, the capabilities a
// client declares), so no shared cache may serve one caller's answer to
// another. `ttlMs` 0: a listing follows the running build and its switches,
// so a client reads it again when it needs it. The SDK writes these on a
// 2026-07-28 answer only; a 2025-era answer never carries them.
const PRIVATE_NO_REUSE = Object.freeze({ ttlMs: 0, cacheScope: "private" });
// The prompts a person's chat app lists: each takes one plain answer (a
// question, a topic, a link or a site name).
export const PERSON_PROMPTS = new Set(["search-and-cite", "article-digest", "document-brief", "any-to-markdown", "domain-age"]);
export const MCP_CACHE_HINTS = Object.freeze({
  "tools/list": PRIVATE_NO_REUSE, "prompts/list": PRIVATE_NO_REUSE, "resources/list": PRIVATE_NO_REUSE,
  "resources/templates/list": PRIVATE_NO_REUSE, "resources/read": PRIVATE_NO_REUSE, "server/discover": PRIVATE_NO_REUSE,
});
/** A self-hosted copy's connector id: its site's name in place of the
 *  registered one, under its own host, reversed, as the registry writes them. */
const ownServerId = (serverName, site) => {
  let host = "self-hosted";
  try { host = new URL(site).hostname.split(".").reverse().join("."); } catch { /* no address set */ }
  return `${host}/${ownServerName(serverName)}`;
};
const ownServerName = (serverName) => (isHostedService() ? serverName : serverName.replace(/^agent402/, () => ownSiteWords().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "server"));
export function mcpServerCard({ baseUrl, path = "/mcp", serverName = "agent402", toolCount, mpp = mppMethodsSummary().enabled }) {
  const site = baseUrl || MCP_SERVER_WEBSITE;
  return {
    ...(SERVER_CARD_SCHEMA ? { $schema: SERVER_CARD_SCHEMA } : {}),
    name: isHostedService() ? `${MCP_REGISTRY_NAMESPACE}/${serverName}` : ownServerId(serverName, site),
    version: VERSION,
    title: ownNames("Agent402"),
    description: ownNames(mcpShortDescription({ mpp, card: creditsSalesEnabled() })),
    websiteUrl: site,
    repository: { url: REPO_URL, source: "github" },
    icons: [{ src: `${site}/logo.svg`, mimeType: "image/svg+xml", sizes: ["any"] }, { src: `${site}/logo.png`, mimeType: "image/png", sizes: ["512x512"] }],
    remotes: [{ type: "streamable-http", url: `${site}${path}`, supportedProtocolVersions: [MODERN_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS] }],
    _meta: { [SERVER_CARD_META_KEY]: { tools: toolCount, fingerprints: `${site}${path}${FINGERPRINTS_SUBPATH}` } },
  };
}

/** An answer that quotes outside sellers' text: the JSON in the text content
 *  sits inside a fence under a lead line that says the seller text is data
 *  (src/listing-text.js fencedSellerData); structuredContent is the object. */
export const sellerDataResult = (raw) => { const obj = withSellerProvidedNote(raw); return mcpJsonResult(obj, `${SELLER_DATA_LEAD}\n${fencedSellerData(obj)}`); };
/** A search answer, fenced as above when its ad (src/seller-ads.js) quotes the seller who paid for it. */
const withAdResult = (obj) => (obj.sponsored?.[0]?.sellerProvided || obj.boardAnswers ? sellerDataResult(obj) : mcpJsonResult(obj));
// The connector's CORS set (credential-free; see the note in mountMcp). Also
// set by the server's error handler on an answer for a connector path that
// never reached the mount (a body the JSON parser refused, a body too large),
// so a browser client reads that error instead of an opaque network failure.
// Never Access-Control-Allow-Credentials.
const MCP_CORS_HEADERS = Object.freeze([
  ["Access-Control-Allow-Origin", "*"],
  ["Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS"],
  ["Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID"],
  ["Access-Control-Expose-Headers", "Mcp-Session-Id"],
]);
export function setMcpCors(res) {
  for (const [name, value] of MCP_CORS_HEADERS) res.setHeader(name, value);
}
/** A connector path: /mcp itself or below it (not /mcp-something). */
export const isMcpPath = (path) => /^\/mcp(\/|$)/.test(String(path || ""));

export function mountMcp(app, catalog, { baseUrl, isComputePayable, onServed = () => {}, onPaidCutoff = () => {}, getLeaderboard = null, getMppLeaderboard = null, mppLoopback = null, x402Loopback = null, creditsLoopback = null, creditsJobs = null, creditsAccountOf = null, payWires = null, decideFeedback = null, taskStore = null, taskStoreDir = null, path = "/mcp", profile = null, maxToolInputElements = MCP_MAX_TOOL_INPUT_ELEMENTS, serverCardAliases = [], offerCacheMax = OFFER_CACHE_MAX, quietMiss = () => false, externalServes = null, needServedElsewhere = null, onRoutingAnswer = () => {}, isOwnTraffic = () => false, sponsoredFor = null, onSearch = () => {}, requestBoard = null }) {
  // The wires this mount takes in the call. `payWires` is the boot's own
  // account (src/connector-pay.js connectorWires, the source the pages read):
  // a wire it denies has no loopback here, so the capability advertisement,
  // the gates, the tasks path and the copy all read one answer. A FREE_MODE
  // boot with MPP_SECRET_KEY set takes no MPP credential anywhere.
  if (payWires?.mpp === false) mppLoopback = null;
  if (payWires?.x402 === false) x402Loopback = null;
  // The directory connector (`profile.directory`, src/claude-directory.js):
  // only the allowlisted tools that pass the directory policy, each under its
  // own name, plus its search and credits.balance; paid from a connector
  // grant's credits only (no payment in the call, no tasks, no ads, no
  // skills, no prompts), and answered only under a grant.
  const directory = profile?.directory === true;
  let directoryServed = [];
  if (directory) {
    const { served, refused } = directoryEntries(catalog, { identityBound: isIdentityBoundRoute });
    for (const r of refused) console.warn(`[mcp] ${path}: ${r.slug} is not served here (${r.reason})`);
    const keep = new Set(served.map((e) => e.slug));
    catalog = Object.fromEntries(Object.entries(catalog).filter(([, d]) => keep.has(d?.slug)));
    directoryServed = served.map((e) => ({ ...e, description: directoryDescription(e, e.def), inputSchema: directoryInputSchema(e, e.def) }));
    mppLoopback = null; x402Loopback = null; sponsoredFor = null; decideFeedback = null; getLeaderboard = null; getMppLeaderboard = null; externalServes = null; needServedElsewhere = null; requestBoard = null;
    profile = {
      ...profile,
      serverName: DIRECTORY_SERVER_NAME,
      flagshipSlugs: served.map((e) => e.slug),
      mcpNames: Object.fromEntries(served.map((e) => [e.slug, e.name])),
      metaTools: false,
      instructions: directoryInstructions(baseUrl, { names: served.map((e) => e.name) }),
    };
  }
  const directoryEntryOf = (slug) => directoryServed.find((e) => e.slug === slug) || null;
  // sellers.list is listed and answered only when the connector opts in (AGENT402_SHOW_ROUTER=1).
  const sellersListed = Boolean(getLeaderboard) && process.env.AGENT402_SHOW_ROUTER === "1";
  const scoped = profile?.metaTools === false;
  // The request board's connector tools (src/request-board-routes.js): listed and answered only while REQUEST_BOARD is on and this mount was handed the board.
  const boardMcp = () => { try { return typeof requestBoard === "function" && !scoped && !directory ? requestBoard() || null : null; } catch { return null; } };
  const HIDDEN_WHEN_SCOPED = new Set([META_MCP_NAMES.search_tools, META_MCP_NAMES.find_tool, META_MCP_NAMES.call_tool, META_MCP_NAMES.request_tool, META_MCP_NAMES.list_top_sellers]);
  const listable = (arr) => (scoped ? arr.filter((t) => !HIDDEN_WHEN_SCOPED.has(t.name)) : arr);
  // Live per-tool prices for the skill-pack a la carte comparison. Built once
  // from the same catalog this connector serves, so the number an agent sees
  // next to a pack is the price it would actually pay for the steps.
  const packPriceIndex = new Map();
  for (const def of Object.values(catalog)) {
    const n = Number(String(def?.price ?? "").replace(/[^0-9.]/g, ""));
    if (Number.isFinite(n) && def?.slug) packPriceIndex.set(String(def.slug).toLowerCase(), n);
  }
  const toolPriceUsd = (slug) => packPriceIndex.get(String(slug).toLowerCase()) ?? null;
  // Prices quoted in this connector's prose, read from the catalog it serves.
  const fmtUsd = (n) => (n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);
  const priceText = (slug) => { const n = toolPriceUsd(slug); return n == null ? null : fmtUsd(n); };
  const gatewayTierUsd = [...packPriceIndex.entries()].filter(([slug]) => /^v1-(chat|embeddings)/.test(slug) && !/metered/.test(slug)).map(([, n]) => n).filter((n) => n > 0);
  const gatewayRange = gatewayTierUsd.length ? `${fmtUsd(minOf(gatewayTierUsd))}–${fmtUsd(maxOf(gatewayTierUsd))}` : null;
  const gatewayFlat = [["chat nano", priceText("v1-chat-nano")], ["auto (eval-ranked model routing)", priceText("v1-chat-auto")], ["embeddings", priceText("v1-embeddings")]].filter(([, p]) => p).map(([k, p]) => `${k} ${p}`).join(", ");
  // Chains the agent402-mcp npm server resolves by name in AGENT402_NETWORKS
  // (mcp/networks.js, every rail since 0.13.25, pinned by test-legal-claims.js);
  // a CAIP-2 id works on every published version. Arc is shown by its CAIP-2
  // id so the setup line works on versions before 0.13.25 too.
  const NPM_EVM_PRESETS = { base: "Base", polygon: "Polygon", arbitrum: "Arbitrum One", monad: "Monad", celo: "Celo", avalanche: "Avalanche C-Chain", sei: "Sei", optimism: "OP Mainnet", robinhood: "Robinhood Chain", arc: "Arc", ink: "Ink" };
  const SETUP_NAMED = ["Base", "Polygon", "Arbitrum One", "Robinhood Chain", "Arc"];
  const presetOf = (name) => Object.keys(NPM_EVM_PRESETS).find((k) => NPM_EVM_PRESETS[k] === name);
  const otherEvm = RAILS.filter((r) => r.chainId && !SETUP_NAMED.includes(r.name)).map((r) => (presetOf(r.name) ? `${presetOf(r.name)} (${r.caip2})` : `${r.name} ${r.caip2}`));
  // The variables a reader sets on the npm server; the wallet warning is its
  // own sentence after the command (NPM_WALLET_WARNING).
  const npmEvmSetup = `${Object.entries(ownMcpEnv(baseUrl)).map(([k, v]) => `${k}=${v}, `).join("")}AGENT_KEY=0x<private key> for EVM (USDC on Base, Polygon or Arbitrum One; USDG on Robinhood Chain via AGENT402_NETWORKS=robinhood; USDC on Arc via AGENT402_NETWORKS=eip155:5042${otherEvm.length ? `; any other EVM rail by name or CAIP-2 id in AGENT402_NETWORKS: ${otherEvm.join(", ")}` : ""})`;
  const NPM_WALLET_WARNING = "Use a new wallet holding only a few dollars of USDC, never your main wallet.";
  // MPP start-here set (src/mpp-flagship.js) as served by this connector's
  // catalog, prices read from it. Surfaced in payment.info.
  const mppStartHere = mppFlagshipRows(catalog).map((r) => ({ slug: r.slug, method: r.method, path: r.path, url: `${baseUrl}${r.path}`, price: r.price, why: r.why }));
  const tools = new Map(); // slug -> { def, free }
  for (const def of Object.values(catalog)) {
    tools.set(def.slug, { def, free: isComputePayable(def) });
  }
  const freeCount = [...tools.values()].filter((t) => t.free).length;
  const freeSlugs = new Set([...tools.entries()].filter(([, t]) => t.free).map(([slug]) => slug));

  // Skills over MCP (io.modelcontextprotocol/skills, src/mcp-skills.js): each
  // skill pack served as an Agent Skill. Armed by MCP_SKILLS=on, and only on a
  // mount that lists catalog.call, the call every skill body names.
  const skillSet = mcpSkillsEnabled() && !scoped
    ? buildSkillSet({ freeSlugs, priceOf: (slug) => tools.get(slug)?.def?.price ?? null, toolOf: (slug) => tools.get(slug)?.def ?? null })
    : null;

  // MCP Tasks (io.modelcontextprotocol/tasks). Armed only when tasks are enabled
  // AND the MPP loopback exists: the whole point is selling the long-running
  // composites, every one of which is wallet-only, so with no paid path there is
  // nothing a task could carry. Construction runs the boot sweep, which resolves
  // any run orphaned by the previous process BEFORE the first tasks/get.
  // ONE store per process, whatever the mount count (security review
  // 2026-09-10): a second mount (/mcp/sec) built its own store over the same
  // directory, so records were shared through disk but the in-memory `runs`
  // map (the AbortControllers) was not - a tasks/cancel on the other path
  // wrote "cancelled" without aborting the loopback, the run settled anyway,
  // and the delivered 200 was discarded as a "you were not charged" cancel.
  const tasks = mcpTasksEnabled() && mppLoopback
    ? (taskStore || (sharedTaskStore ??= createTaskStore({
      dir: taskStoreDir,
      // A paid result it cannot keep names its refund lookup on this origin.
      origin: baseUrl,
      // A settled 200 whose result we could not retain is the one charged-but-
      // undelivered case this path can produce. The refund ledger demands
      // POSITIVE proof of a charge, so an unreadable receipt records nothing.
      // `requestId` keys a debt that has no settle transaction to the run.
      onChargedFailure: async ({ slug, receipt, priceUsd, requestId = null }) => {
        try {
          const { recordRefundOwed, receiptProvesCharge } = await import("./refund-ledger.js");
          if (!receiptProvesCharge(receipt)) return;
          recordRefundOwed({
            slug,
            network: receipt?.network ?? null,
            payer: receipt?.payer ?? receipt?.from ?? null,
            priceUsd,
            tx: receipt?.transaction ?? receipt?.tx ?? null,
            httpStatus: 500,
            requestId,
          });
        } catch { /* recording a debt must never break the serving path */ }
      },
    })))
    : null;

  // Flagship first-class tools: demand SKUs agents should see without a
  // find_tool round-trip (PDF, macro series, weather, render, data, STT, memory).
  // Most are wallet-only on this authless connector — calling one returns
  // paid-access setup (same as call_tool on a wallet slug). The long catalog
  // stays behind search_tools / find_tool / call_tool. Total tools/list size
  // stays in Glama's ~3–15 well-scoped band: meta tools + these flagships.
  // Keep FLAGSHIP_SLUGS in sync with mcp/index.js DEFAULT_CURATED.
  const flagshipSet = new Set();
  for (const slug of (profile?.flagshipSlugs || FLAGSHIP_SLUGS)) {
    if (tools.has(slug)) flagshipSet.add(slug);
  }

  // The x402 MCP wire (src/mcp-x402.js): a flagship called by its listed name
  // is paid on its internal twin (src/mcp-x402-routes.js: resource /mcp, an
  // MCP discovery extension); catalog.call, and a flagship with no twin on
  // this boot, is paid on the slug's own HTTP route and challenge. Either way
  // the loopback carries the payment as PAYMENT-SIGNATURE and the route's x402
  // paywall verifies, runs and settles it (settle after a <400 answer only).
  // Fixed-price unpaid offers (x402Offer): the twins', and a free tool's at
  // its limit. One entry per route, `offerCacheMax` routes at most.
  const offerCache = new Map();
  const x402TwinSlugs = new Set(x402Loopback ? mcpX402Entries(catalog).map((e) => e.slug) : []);
  // The wires a paid tool is payable over in the call on this mount, for the
  // listed descriptions: "x402 or MPP", "x402", "MPP" or "".
  // Every text this connector writes about paying in the call reads these
  // two; a wire `payWires` denies has no loopback (top of this function).
  const payX402 = Boolean(x402Loopback);
  const payMpp = Boolean(mppLoopback);
  const inCallWires = [payX402 && "x402", payMpp && "MPP"].filter(Boolean).join(" or ");
  // What a tool whose run outlasts the blocking wait takes: the x402 wire is
  // blocking only, so a long call is paid in the call over MPP (as a task).
  /** True when this tool's run can outlast the blocking wait: the x402 wire
   *  refuses its signed retry (payOverX402), so no x402 offer is made for it. */
  const isLongCall = isLongConnectorCall;
  // Whether the credits connector (/mcp/credits) would pay for this tool: the
  // credits gate refuses wallet-identity routes and routes that buy from an
  // outside seller (src/credits.js, on the same two readings server.js hands
  // it); a long call runs as a job (src/credits-jobs.js). A refusal's next step offers
  // the credits connector only where it would pay (src/next-step-copy.js).
  const creditsConnectorPays = (def) => !(Boolean(def?.identityBound) || isIdentityBoundRoute(def) || paysThirdParty(def));
  // What a row tells an app signed in to credits: how this account pays, in
  // the account's words, never a wallet wire (src/credits-description.js).
  const signedInAccess = (def, free) => (free ? "free here (rate-limited)" : creditsConnectorPays(def) ? "paid from this account's credits" : "not payable from credits");
  /** A catalog description as this caller reads it: an app signed in to
   *  credits gets it without the wallet's pay sentences. */
  const describedFor = (text, signedIn) => (signedIn ? creditsDescription(text) : String(text ?? ""));
  // A search row's description ends on a whole sentence (src/search-summary.js).
  const rowSummary = (t) => searchSummary(t);
  const packSteps = new Map(SKILL_PACKS.map((p) => [p.slug, p.toolSlugs]));
  const coversField = (def) => { const c = searchCovers(def, packSteps); return c ? { covers: c } : {}; };
  const longCallNote = payX402
    ? `a tool whose run can outlast this connector's blocking wait (${Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000)} s) is not paid here over x402: ${payMpp ? "pay it here over MPP as an MCP task, or call" : "call"} its HTTP route with Prefer: respond-async`
    : "";
  /** The route an x402 payment for this call is replayed to. */
  const x402TargetOf = (def, isNamed) => {
    if (!isNamed || !x402TwinSlugs.has(def.slug) || !flagshipSet.has(def.slug)) return def;
    const method = String(def.route || "POST /").split(" ")[0];
    return { ...def, route: `${method} ${mcpX402PathOf(def.slug)}` };
  };

  /** The outputSchema tools/list gives a flagship: the hand-written one,
   *  else the one inferred from its published example (made once). */
  const inferredOutputSchemas = new Map();
  const flagshipOutputSchemaOf = (def) => {
    if (FLAGSHIP_OUTPUT_SCHEMAS[def.slug]) return FLAGSHIP_OUTPUT_SCHEMAS[def.slug];
    if (!inferredOutputSchemas.has(def.slug)) inferredOutputSchemas.set(def.slug, outputSchemaFromExample(def.discovery?.output?.example));
    return inferredOutputSchemas.get(def.slug);
  };
  /** The outputSchema a payment-required result for this call is held to
   *  (src/mcp-x402.js fitsListedOutputSchema): a listed flagship's own,
   *  catalog.call's envelope, or none for a name that is not listed (a former
   *  flagship), which no client holds to a schema. */
  const listedOutputSchemaOf = (def, isNamed) => {
    if (!isNamed) return META_OUTPUT_SCHEMAS["catalog.call"];
    return flagshipSet.has(def.slug) ? flagshipOutputSchemaOf(def) : null;
  };

  const schemaOf = (def) => {
    const s = def.discovery?.inputSchema;
    return s ? { type: "object", ...s } : { type: "object" };
  };

  // Listed MCP names use Smithery dot-notation (domain.action). CallTool also
  // accepts prior snake/digit aliases via resolveListedName + this map.
  const toSnake = (slug) => String(slug).replace(/-/g, "_");
  const NAMES = { ...FLAGSHIP_MCP_NAMES, ...(profile?.mcpNames || {}) };
  const mcpNameOf = (slug) => NAMES[slug] || toSnake(slug);
  // Prior free-utility MCP names still route so older clients do not hard-break
  // after the flagship swap (they are no longer listed in tools/list).
  const LEGACY_MCP_ALIASES = {
    generate_hash: "hash", convert_units: "unit-convert", generate_qr: "qr",
    format_json: "json-format", decode_jwt: "jwt-decode", convert_base64: "base64",
    generate_uuid: "uuid", parse_csv: "csv-to-json", convert_timezone: "timezone-convert",
    get_wallet_balances: "wallet-balances", get_wallet_transactions: "wallet-transactions",
    base64_convert: "base64", qr_generate: "qr", uuid_generate: "uuid", hash_generate: "hash",
  };
  // Every accepted spelling of a first-class tool name -> its catalog slug
  // (dotted name, prior snake aliases, plain snake form, raw kebab slug).
  const namedToolSlugs = new Map();
  const dottedToSlug = Object.fromEntries(
    Object.entries(NAMES).map(([slug, dotted]) => [dotted, slug])
  );
  for (const slug of flagshipSet) {
    namedToolSlugs.set(mcpNameOf(slug), slug);
    namedToolSlugs.set(toSnake(slug), slug);
    namedToolSlugs.set(slug, slug);
  }
  for (const [alias, canonical] of Object.entries(MCP_CALL_ALIASES)) {
    const slug = dottedToSlug[canonical];
    if (slug && flagshipSet.has(slug)) namedToolSlugs.set(alias, slug);
  }
  // Former flagships (the main connector only): never listed, still callable
  // by every name they were listed under. Not a flagship here, so a call is
  // priced and paid on the tool's own HTTP route, as catalog.call is.
  if (!profile?.flagshipSlugs) {
    const formerBySlug = Object.fromEntries(Object.entries(FORMER_FLAGSHIP_MCP_NAMES).map(([slug, dotted]) => [dotted, slug]));
    for (const [slug, dotted] of Object.entries({ ...FORMER_FLAGSHIP_MCP_NAMES, ...PERSON_MCP_NAMES })) {
      if (!tools.has(slug) || namedToolSlugs.has(dotted)) continue;
      namedToolSlugs.set(dotted, slug);
      namedToolSlugs.set(dotted.replace(/\./g, "_"), slug);
      if (!namedToolSlugs.has(slug)) namedToolSlugs.set(slug, slug);
      if (!namedToolSlugs.has(toSnake(slug))) namedToolSlugs.set(toSnake(slug), slug);
    }
    for (const [alias, canonical] of Object.entries(MCP_CALL_ALIASES)) {
      const slug = formerBySlug[canonical];
      if (slug && tools.has(slug) && !namedToolSlugs.has(alias)) namedToolSlugs.set(alias, slug);
    }
  }
  for (const [alias, slug] of Object.entries(LEGACY_MCP_ALIASES)) {
    if (tools.has(slug)) {
      namedToolSlugs.set(alias, slug);
      // Also accept the raw kebab / snake slug so older CallTool clients that
      // still send "base64" / "hash" (not listed anymore) keep working.
      namedToolSlugs.set(slug, slug);
      namedToolSlugs.set(toSnake(slug), slug);
    }
  }
  // A concise "Returns { … }" clause from a tool's documented example so every
  // flagship tool advertises its output shape, not just its input.
  const returnsHint = (def) => {
    const ex = def.discovery?.output?.example;
    if (!ex || typeof ex !== "object") return "";
    const keys = Object.keys(ex).slice(0, 8);
    return keys.length ? ` Returns { ${keys.join(", ")} }.` : "";
  };

  // Most rows one catalog.search answer carries. A ranking, so a ceiling is
  // right; publishing it beside the rows is what stops the ceiling being read
  // as the match count.
  const SEARCH_LIMIT_MAX = 25;

  // catalog.search is /api/find's ranking (src/find.js findTools, which bounds
  // the query it reads) in this tool's own row shape, so every search surface
  // puts the same tool first. `weak`: no row does the task; `matched` is how
  // many tools matched at all, the number the rows alone would withhold.
  function searchTools(query, limit = 10, signedIn = false) {
    const asked = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), SEARCH_LIMIT_MAX);
    const found = findTools(catalog, query, { k: asked, baseUrl, powSlugs: freeSlugs });
    const weak = found.count === 0 || (found.results[0]?.score ?? 0) < FIND_WEAK_SCORE || found.rarestTermCovered === false;
    const rows = found.results.map((t) => tools.get(t.slug)).filter(Boolean).map(({ def, free }) => ({
      slug: def.slug,
      price: def.price,
      ...quotedFields(def),
      // Credits are offered only where the credits gate would pay: a wallet-identity
      // route or one that buys from an outside seller is a wallet payment only.
      access: signedIn ? signedInAccess(def, free) : free ? "free here (rate-limited)" : creditsConnectorPays(def) ? `paid (USDC via x402 / MPP - agent402-mcp with AGENT_KEY, or a prepaid credits key${creditsKeyQualifier()} as AGENT402_CREDITS_KEY)` : "paid (USDC via x402 / MPP from a wallet - agent402-mcp with AGENT_KEY; credits do not pay for this tool)",
      description: rowSummary(describedFor(def.description, signedIn)),
      // The checks or steps a multi-check tool or skill pack runs.
      ...coversField(def),
      inputSchema: schemaOf(def),
      ...(weak ? { weak: true } : {}),
    }));
    return { rows, weak, matched: found.matched ?? rows.length, notOffered: found.notOffered || null };
  }

  // `x402`: the result this text rides on carries an x402 PaymentRequired;
  // `mpp`: it carries MPP challenges. Each names only the wires on offer.
  // A long call (isLongCall) is never invited to sign an x402 payment: it is
  // paid here over MPP as a task, or on its HTTP route as a job.
  // catalog.find's `access` for a paid tool asked without a sign-in. A wallet
  // pays every paid tool; prepaid credits are named where they pay for this
  // one: the credits connector while it is on (the card path from an app),
  // else a credits key on the npm server, "already issued" while none is sold.
  // A wallet pays here, in the call, over the wires this mount carries.
  const walletPays = (def) => (inCallWires && (payMpp || !isLongCall(def)) ? `payable here, in the call, over ${isLongCall(def) ? "MPP" : inCallWires}, or on the agent402-mcp npm server` : "USDC via x402 - use the agent402-mcp npm server");
  /** " Did you mean ...?" for a name no tool here has, or "". */
  function nearestSentence(name) {
    const near = closeNames(name, tools.keys()).slice(0, 3);
    return near.length ? ` Did you mean ${near.join(", ")}?` : "";
  }
  function unsignedPaidAccess(def) {
    if (def?.creditsOnly === true) return creditsConnectorOn() ? `paid: prepaid credits only, bought by ${creditsPayPhrase()} (add ${baseUrl}${CREDITS_CONNECTOR_PATH} as the connector and sign in with your email)` : `paid: a prepaid credits key only${creditsKeyQualifier()}, as AGENT402_CREDITS_KEY on the agent402-mcp npm server`;
    if (!def || !creditsConnectorPays(def)) return `wallet required (${walletPays(def)})`;
    if (creditsConnectorOn()) return `paid: prepaid credits bought by ${creditsPayPhrase()} (add ${baseUrl}${CREDITS_CONNECTOR_PATH} as the connector and sign in with your email), or a wallet (${walletPays(def)})`;
    return `paid: a prepaid credits key${creditsKeyQualifier()} as AGENT402_CREDITS_KEY on the agent402-mcp npm server, or a wallet (${inCallWires ? walletPays(def) : "USDC via x402, on that server"})`;
  }
  // The plain sentence a person reads first: the price, that the tool is not
  // free here, and what to do next from a phone or a computer, prepaid
  // credits named where they pay for this tool (src/next-step-copy.js). It
  // opens the readable text, and it is the `error` the x402 PaymentRequired
  // of the same result opens with (src/mcp-x402.js withLead).
  const walletRequiredLead = (def) => `This tool requires payment; see payment.info. "${def.slug}" (${callPriceLabel(def)}/call) is not part of this hosted free tier. ${connectorNextStep(baseUrl, { creditsPay: creditsConnectorPays(def) })}`;
  function walletRequiredText(def, { x402 = false, mpp = payMpp } = {}) {
    // Paid from a prepaid credits key only: no wallet payment is taken for it.
    if (def.creditsOnly === true) return `This tool is paid from prepaid credits only; it takes no wallet payment. "${def.slug}" costs ${callPriceLabel(def)} a call. ${creditsConnectorOn() ? connectorNextStep(baseUrl, { creditsPay: true }) : `Set AGENT402_CREDITS_KEY to a credits key${creditsKeyQualifier()} on the agent402-mcp npm server.`} Or call ${def.route} with the header Authorization: Bearer a402_<key>. Docs: ${baseUrl}/tools/${def.slug}`;
    const lead = walletRequiredLead(def);
    if (isLongCall(def)) {
      const asTask = mpp && Boolean(tasks);
      return [
        lead,
        `It can run up to ${Number(def.asyncProfile?.maxSeconds)} s, longer than this connector's blocking wait (${Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000)} s)${payX402 ? ", so it is not paid here over x402" : ""}.`,
        ...(asTask ? [`Pay it RIGHT HERE over MPP as an MCP task: call again declaring the MCP tasks extension on the request (_meta["${CLIENT_CAPABILITIES_META}"].extensions["${TASKS_EXTENSION}"]) with an MPP credential in _meta["org.paymentauth/credential"], and the run is handed back as a task handle to poll.`] : []),
        `${asTask ? "Or call" : "Call"} its HTTP route ${def.route} with the header Prefer: respond-async and any x402 client: it answers 202 with a job link.`,
        `Or run the npm server with a funded wallet: npx agent402-mcp with env ${npmEvmSetup}. ${NPM_WALLET_WARNING} Docs: ${baseUrl}/tools/${def.slug}`,
      ].join(" ");
    }
    const here = x402 || mpp;
    return [
      lead,
      ...(x402 ? [`Pay it RIGHT HERE over x402: sign one of the accepts in this result's PaymentRequired (the JSON in its first text block) and call again with the payment in _meta["x402/payment"] - an x402 MCP client does this automatically; the settle receipt comes back in _meta["x402/payment-response"].`] : []),
      ...(mpp ? [`${x402 ? "Or pay it here" : "Pay it RIGHT HERE"} over MPP: call again with an MPP credential in _meta["org.paymentauth/credential"] - mppx's McpClient.wrap() does this automatically (USDC on Base/Celo via evm.charge, or native Tempo via tempo.charge); the receipt comes back in _meta["org.paymentauth/receipt"].`] : []),
      `${here ? "Or, from" : "To pay it from"} Claude or any MCP client, run the npm server with a funded wallet:`,
      `npx agent402-mcp with env ${npmEvmSetup} and/or SOLANA_AGENT_KEY=<base58 secret> (USDC on Solana); spend caps: AGENT402_MAX_PER_CALL, AGENT402_BUDGET. ${NPM_WALLET_WARNING}`,
      `Or call it over HTTP with any x402 client. Docs: ${baseUrl}/tools/${def.slug}`,
    ].join(" ");
  }

  // `skillsCaps`: the skills capability is on THIS server instance: true on
  // every request while skills are armed, so initialize and server/discover
  // advertise it and resources/list and resources/read answer it.
  /** The catalog entry a tools/call names: a flagship by any of its
   *  spellings, or catalog.call's slug. The dispatch and the payment-limit
   *  test below both read it, so they cannot disagree on the target. */
  const OWN_ORIGIN = (() => { try { return new URL(baseUrl).origin; } catch { return ""; } })();
  function callTargetOf(name, args) {
    const namedSlug = namedToolSlugs.get(name) ?? namedToolSlugs.get(String(name).replace(/_/g, "-")) ?? null;
    const isNamed = namedSlug !== null;
    if (name !== "catalog.call" && !isNamed) return { isNamed, resolvedSlug: null, entry: null };
    const resolvedSlug = isNamed ? namedSlug : String(args?.slug ?? "");
    return { isNamed, resolvedSlug, entry: tools.get(resolvedSlug) || null };
  }

  // The names the CallTool handler answers before it resolves a target.
  const answeredBeforeTarget = (name, args) => (scoped && HIDDEN_WHEN_SCOPED.has(name))
    || ["catalog.search", "catalog.find", "demand.request", "server.describe", "payment.info", ACCOUNT_MCP_NAMES.credits_balance].includes(name)
    || (name === "decide.feedback" && Boolean(decideFeedback))
    || ((name === BOARD_POST_TOOL || name === BOARD_MINE_TOOL) && Boolean(boardMcp()))
    || (name === "sellers.list" && sellersListed);

  /** True when this call is replayed to a paywall with the payment in its
   *  _meta (payOverMpp or payOverX402 below) and that payment is plausible
   *  (metaCarriesPayment): an MPP credential on a paid tool while the MPP
   *  gates are mounted, or, with no MPP credential, an x402 payment on any
   *  tool while the x402 wire is on. Never throws. */
  function reachesPaidReplay(name, args, meta) {
    try {
      if (answeredBeforeTarget(name, args) || !metaCarriesPayment(meta)) return false;
      const { entry } = callTargetOf(name, args);
      if (!entry) return false;
      if (credentialHeaderFromMeta(meta)) return Boolean(mppLoopback) && !entry.free;
      return Boolean(x402Loopback);
    } catch { return false; }
  }

  /** True when a tools/call message goes to a paywall with a way to pay: its
   *  _meta carries a plausible payment that a paywall replay reads
   *  (reachesPaidReplay), or it names a paid tool under a connector grant and
   *  carries no payment of its own, so the credits gate pays it
   *  (payOverCredits). The transport and the CallTool handler both read it, so
   *  they cannot disagree on which calls are left off the request count. It
   *  says where the call goes, not that it pays: the paywall's answer does
   *  (paymentRefused). Never throws. */
  function payingCallOf(message, grant) {
    try {
      if (!message || typeof message !== "object" || message.method !== "tools/call") return false;
      const p = message.params && typeof message.params === "object" ? message.params : {};
      const args = p.arguments && typeof p.arguments === "object" ? p.arguments : {};
      const name = resolveListedName(p.name);
      if (reachesPaidReplay(name, args, p._meta)) return true;
      if (!grant || !creditsLoopback || answeredBeforeTarget(name, args)) return false;
      const { entry } = callTargetOf(name, args);
      if (!entry || entry.free || credentialHeaderFromMeta(p._meta)) return false;
      // An x402 payment in the call is paid (or refused) on the x402 wire, not from credits.
      const x402Read = x402Loopback ? readPaymentFromMeta(p._meta) : null;
      return !(x402Read && (!x402Read.ok || x402Read.payment));
    } catch { return false; }
  }

  // Titles + safety annotations on every tool are required for listing in
  // Anthropic's connector directory. A host may run a read-only tool without
  // asking its user, so readOnlyHint is true only for a tool that can never
  // charge and never writes on any path here: the catalog lookups, the
  // leaderboard read, describe and payment info. Every tool that can charge
  // (each flagship, catalog.call) or leaves something behind is not.
  const SAFE = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const OPEN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const CALL_PAID = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  // Ads in catalog.search and catalog.find (src/sponsored-listing.js): only on a mount the
  // server hands `sponsoredFor`, and only while SPONSORED_LISTINGS or SELLER_ADS is on.
  const adsOnNow = () => typeof sponsoredFor === "function" && anyAdsShown();
  // A flagship reaches the network and can charge: not read-only, open-world.
  const NET = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  // memory.write replaces the value a key held.
  const OVERWRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
  // decide.execute runs a plan's tools and buys from outside sellers, as
  // catalog.call can: destructive, like it.
  const flagshipHints = (slug) => (slug === "memory-write" ? OVERWRITE : slug === "decide-execute" ? CALL_PAID : NET);
  /** The tools this mount lists, in order and dotted names, before any
   *  plain-names rewrite or fingerprint (listingFor). */
  // An app signed in to credits (`signedIn`) is told that its balance pays.
  const listedTools = (signedIn = false) => listable([
      {
        name: META_MCP_NAMES.search_tools,
        title: "Search the Agent402 tool catalog",
        annotations: { title: "Search the Agent402 tool catalog", ...SAFE },
        description:
          `Use when comparing tools by keyword: searches the 500+ Agent402 tools (${tools.size} loaded here). Returns { results, workflows }; run one with catalog.call. ${freeCount} pure-CPU tools run free (proof-of-work); the rest are paid${signedIn ? ", most from this account's credits." : inCallWires ? `, payable here over ${inCallWires} (payment in _meta) or via npx agent402-mcp with a wallet.` : ", via npx agent402-mcp with a wallet."}${adsOnNow() ? sponsoredToolSentence() : ""}`,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: 'What you need, e.g. "search the web for x402", "answer a question with citations", "decode JWT"' },
            limit: { type: "number", description: "Max results (default 10)" },
            ...(adsOnNow() ? { sponsored: SPONSORED_INPUT } : {}),
          },
          required: ["query"],
        },
        outputSchema: adsOnNow() ? withSponsoredOutput(META_OUTPUT_SCHEMAS["catalog.search"]) : META_OUTPUT_SCHEMAS["catalog.search"],
      },
      {
        name: META_MCP_NAMES.find_tool,
        title: "Resolve a task to the one best Agent402 tool",
        annotations: { title: "Resolve a task to the one best Agent402 tool", ...SAFE },
        description:
          // Shorter while ads run: the listing limit holds the notice and the ad sentence whole.
          adsOnNow() && sponsoredToolSentence()
            ? `Use when you have one task and want the best tool for it, call-ready (free). To compare, use catalog.search${flagshipSet.has("decide") ? "; for several steps, decide.plan" : ""}. ${searchNotice()}${sponsoredToolSentence()}`
            : `Use when you have one task and want the best tool for it, call-ready (free): price, input schema, worked example. Run it with catalog.call. To compare, use catalog.search${flagshipSet.has("decide") ? "; for a job that needs several tools in order use decide.plan" : ""}. ${searchNotice()}`,
        inputSchema: {
          type: "object",
          properties: {
            task: { type: "string", description: 'What you want to do, e.g. "search the web for x402 adoption" or "convert miles to km"' },
            limit: { type: "number", description: "Max results (default 5)" },
            record: { type: "boolean", description: "false: do not keep this search when nothing matches (default true)" },
            ...(adsOnNow() ? { sponsored: SPONSORED_INPUT } : {}),
          },
          required: ["task"],
        },
        outputSchema: adsOnNow() ? withSponsoredOutput(META_OUTPUT_SCHEMAS["catalog.find"]) : META_OUTPUT_SCHEMAS["catalog.find"],
      },
      {
        name: META_MCP_NAMES.call_tool,
        title: "Run an Agent402 tool",
        // Honest hints, read from what this connector can do. Without MPP it
        // runs only the pure-CPU tools (no egress, no state, no spend), which
        // is read-only and closed-world. With MPP a call can carry a payment
        // and run any slug, including ones that write or delete wallet-keyed
        // memory, attest on-chain or buy from another seller, so it is
        // neither read-only nor idempotent, can be destructive, and reaches
        // the outside world. Hosts read readOnlyHint to skip confirmation.
        annotations: { title: "Run an Agent402 tool", ...CALL_PAID },
        description:
          `Use when you know a tool's slug (from catalog.find or catalog.search) and want to run it, with params matching that tool's inputSchema. The ${freeCount} pure-CPU tools run free here, rate-limited, through proof-of-work. ${signedIn ? "Most paid tools are paid from this account's credits." : inCallWires ? `Paid tools are payable here, in the call, over ${inCallWires} (the first answer carries the ask).` : "A paid tool answers with payment setup; see payment.info."} An unknown slug returns an error.`,
        inputSchema: {
          type: "object",
          properties: {
            slug: { type: "string", description: 'Tool slug, e.g. "search" or "unit-convert"' },
            params: { type: "object", description: "Tool input, matching the tool's inputSchema" },
          },
          required: ["slug"],
        },
        outputSchema: META_OUTPUT_SCHEMAS["catalog.call"],
      },
      {
        name: META_MCP_NAMES.get_payment_info,
        title: "Payment and wallet setup",
        annotations: { title: "Payment and wallet setup", ...SAFE },
        description:
          signedIn ? `Use when the person asks how tools are paid for here. This app is signed in to this account's credits, which pay for paid tools under a daily cap. Balance and caps: ${baseUrl}/credits/account.` : `Use when a tool says it needs payment, or before a paid call (free). This connector holds no wallet: ${freeCount} pure-CPU tools run free (proof-of-work), and the rest settle in USDC over x402${payMpp ? " or MPP" : ""}${inCallWires ? ` (payable here, in the call, over ${inCallWires})` : ""}. Covers wallet setup, spend caps, the payment rails and checking a wallet's balance. Returns { connector, freeTier, pay, spendControls, balanceAndHistory }.`,
        inputSchema: { type: "object", properties: {} },
        outputSchema: META_OUTPUT_SCHEMAS["payment.info"],
      },
      // Flagship demand tools — listed first-class so agents see them
      // without a discovery round-trip. Wallet-only on this authless
      // connector: calling returns the payment offer or paid-access setup.
      // A tool credits cannot pay for is not listed to an app signed in to them.
      ...[...flagshipSet].filter((slug) => !signedIn || tools.get(slug).free || creditsConnectorPays(tools.get(slug).def)).map((slug) => {
        const { def, free } = tools.get(slug);
        const ann = flagshipHints(slug);
        const access = free
          ? "[free, no wallet]"
          : `Paid (${callPriceLabel(def)}/call):`;
        const walletNote = free
          ? ""
          : signedIn && creditsConnectorPays(def) ? " Paid from this account's credits."
          : ` This hosted connector holds no wallet: ${inCallWires ? `pay it here, in the call, over ${inCallWires}, or ` : ""}run npx agent402-mcp with a funded wallet (AGENT_KEY)${creditsConnectorPays(def) ? ` or a prepaid credits key${creditsKeyQualifier()} (AGENT402_CREDITS_KEY)` : ""}, or any x402 client.`;
        const outSchema = flagshipOutputSchemaOf(def);
        return {
          name: mcpNameOf(slug),
          title: humanTitle(def.name, slug),
          annotations: { title: humanTitle(def.name, slug), ...ann },
          // Led by when to use it (src/mcp-flagship.js), as the stdio package lists it.
          description: listedDescription(slug, access, describedFor(def.description, signedIn), `${returnsHint(def)}${walletNote}`, def.name),
          inputSchema: schemaOf(def),
          outputSchema: outSchema,
        };
      }),
      // request_tool is the only meta tool that WRITES (a wish row).
      {
        name: META_MCP_NAMES.request_tool,
        title: "Request a tool Agent402 does not have",
        annotations: {
          title: "Request a tool Agent402 does not have",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        description: `[free] Use when catalog.search and catalog.find found nothing that fits what you need. Reports a missing capability; frequent requests get built. It runs nothing. Same intake as POST ${baseUrl}/api/wish; totals are public at ${baseUrl}/api/wishes. ${requestNotice()}`,
        inputSchema: {
          type: "object",
          properties: {
            need: { type: "string", maxLength: 500, description: 'What you needed and could not find, in your own words, e.g. "convert a HEIC image to JPEG" or "look up a UK company by registration number"' },
            context: { type: "string", maxLength: 300, description: "Optional: what you were trying to accomplish, or the input you had - helps disambiguate similar-sounding requests." },
          },
          required: ["need"],
          additionalProperties: false,
        },
        outputSchema: META_OUTPUT_SCHEMAS["demand.request"],
      },
      ...(boardMcp() ? boardToolListing() : []),
      {
        // Dotted Smithery Naming (server.describe). Prior snake/digit names
        // remain CallTool aliases via resolveListedName.
        name: META_MCP_NAMES.describe_server,
        title: "About this Agent402 connector",
        annotations: { title: "About this Agent402 connector", ...SAFE },
        description: "[free] Use when you first connect and want orientation. Describes this connector: the tools it lists, how to install (Claude Code / Grok Build / npm), free vs paid tiers, and discovery URLs.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        outputSchema: META_OUTPUT_SCHEMAS["server.describe"],
      },
      ...(decideFeedback ? [{
        name: "decide.feedback",
        title: "Report how a decide plan step went",
        annotations: { title: "Report how a decide plan step went", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        description: "[free] Use when a step of a decide.plan plan has run and you can say whether it worked. Reports success or failure for one step, with optional 1-5 quality and latency. Needs the decisionId and feedbackToken that decide.plan returned; one verdict per step, a later report replaces it. Reports feed tool reliability in future rankings.",
        inputSchema: {
          type: "object",
          properties: {
            decisionId: { type: "string" },
            feedbackToken: { type: "string" },
            step: { type: "integer", minimum: 1 },
            outcome: { type: "string", enum: ["success", "failure"] },
            quality: { type: "integer", minimum: 1, maximum: 5 },
            latencyMs: { type: "integer", minimum: 0 },
            toolId: { type: "string", description: "Optional: a fallback you used instead of the step's primary tool" },
          },
          required: ["decisionId", "feedbackToken", "step", "outcome"],
          additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: {
            ok: { type: "boolean" }, decisionId: { type: "string" }, step: { type: "integer" },
            toolId: { type: "string" }, outcome: { type: "string" }, replaced: { type: "boolean" },
          },
        },
      }] : []),
      ...(sellersListed ? [{
        // Dotted Smithery Naming (sellers.list). Prior snake/digit names
        // remain CallTool aliases via resolveListedName.
        name: META_MCP_NAMES.list_top_sellers,
        title: "List top x402 sellers",
        annotations: { title: "List top x402 sellers", ...OPEN },
        description: "[free] Use when you want to see which x402 or MPP sellers are settling the most right now. Lists ranked sellers from the on-chain settlement leaderboards. wire=x402 (default): x402 sellers by settled calls, USDC totals and distinct buyers. wire=mpp: MPP sellers ranked by inbound USDC.e transfers on Tempo. This host's own wallet is excluded unless include is all.",
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 50, description: "How many sellers to return (default 10)." },
            sort: { type: "string", enum: ["usd", "calls"], description: "x402: rank by settled USDC (default) or by settled call count. mpp: usd = 7-day volume, calls = 7-day transfers (default)." },
            include: { type: "string", enum: ["external", "all"], description: "external (default) hides this host's own wallet; all includes it." },
            wire: { type: "string", enum: ["x402", "mpp"], description: "Which leaderboard: x402 (default, Base USDC settlements) or mpp (Tempo USDC.e transfers to MPP sellers)." },
          },
          additionalProperties: false,
        },
        outputSchema: META_OUTPUT_SCHEMAS["sellers.list"],
      }] : []),
  ]);
  const withoutModeration = (schema) => {
    const { moderation: _m, ...properties } = schema.properties || {};
    return { ...schema, properties };
  };
  // credits.balance: an app signed in to credits reads its own balance and
  // today's spend against its daily cap, free, here (accountTool below).
  const balanceListed = () => Boolean(creditsLoopback && typeof creditsAccountOf === "function");
  const accountTools = () => (balanceListed() ? [{
    name: ACCOUNT_MCP_NAMES.credits_balance,
    title: "Credits balance",
    annotations: { title: "Credits balance", ...SAFE },
    description: "[free] This signed-in account's credits: the balance, what this app spent today (UTC) and its daily cap. Read-only and free. Use when the person asks what is left, before a costly call, or after a refusal for the cap.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        balanceUsd: { type: "number", description: "What the account holds now, in USD" },
        spentTodayUsd: { type: "number", description: "What this app spent from it today (UTC), in USD" },
        dailyCapUsd: { type: "number", description: "The most this app may spend in one UTC day, in USD" },
        day: { type: "string", description: "The UTC day the spend counts (YYYY-MM-DD)" },
      },
      required: ["balanceUsd", "spentTodayUsd", "dailyCapUsd", "day"],
      additionalProperties: false,
    },
  }] : []);
  /** What an app signed in to credits is listed besides (PERSON_MCP_NAMES). */
  const personTools = () => (profile?.flagshipSlugs ? [] : Object.entries(PERSON_MCP_NAMES)).filter(([slug]) => tools.has(slug)).map(([slug, name]) => {
    const { def } = tools.get(slug);
    return { name, title: def.name, annotations: { title: def.name, ...NET }, description: `${PERSON_TOOL_COPY[slug]} AI-generated. $${Number(String(def.price).replace("$", "")).toFixed(2)}${typeof def.quote === "function" ? " and up" : ""} from your credits.`, inputSchema: withoutModeration(schemaOf(def)) };
  });
  // List prices of the listed priced tools, by listed name (dotted and plain).
  const listedPrice = new Map();
  for (const slug of flagshipSet) {
    const price = tools.get(slug)?.def?.price;
    if (typeof price === "string" && price) { listedPrice.set(mcpNameOf(slug), price); listedPrice.set(plainToolName(mcpNameOf(slug)), price); }
  }
  for (const t of personTools()) {
    const price = tools.get(namedToolSlugs.get(t.name))?.def?.price;
    if (typeof price === "string" && price) { listedPrice.set(t.name, price); listedPrice.set(plainToolName(t.name), price); }
  }
  const listedPriceOf = (name) => listedPrice.get(name) ?? null;
  /** The tools/list entries exactly as this mount answers them (plain names
   *  for a ?tool_names=underscore listing), each with its definition
   *  fingerprint in _meta (src/mcp-fingerprints.js). tools/list and
   *  <path>/fingerprints.json both read this, so the two always agree. */
  // The directory connector's listing (src/claude-directory.js): its search,
  // each served tool under its own name and inputs, then credits.balance. A
  // served tool charges this account's credits, so it is annotated as every
  // other connector annotates a tool that can charge (NET): not read-only, so
  // the host asks before each paid call; open-world, not idempotent (each call
  // is a debit), never destructive (nothing of the person's is written). Its
  // search and credits.balance never charge and stay read-only (SAFE).
  const DIRECTORY_PAID = NET;
  // What a directory tool's call costs, as its listing and tools.search say
  // it: the fixed price, "from" a quoted floor, or "up to" the price for a
  // route charged by use (src/directory-price.js, shared with the docs page).
  const directoryPriceLabel = (def) => (directoryChargedByUse(def) ? `up to ${def.price}` : callPriceLabel(def));
  const directoryPriceSentence = (def) => {
    const label = directoryPriceLabel(def);
    return label.startsWith("up to ") ? `Up to ${def.price} a call, charged by use, paid from this account's credits.` : `${label.charAt(0).toUpperCase()}${label.slice(1)} a call, paid from this account's credits.`;
  };
  // The listed description: the entry's lead, then its price, then the source
  // credits its catalog text carries. The price comes before the credits so a
  // long credit line can never push it out of the listing; the bound is wider
  // than the catalog connectors' because every word here was written for the listing.
  const directoryListingText = (e) => clipToolDescription(`${e.lead} ${directoryPriceSentence(e.def)} ${e.description.slice(e.lead.length)}`, DIRECTORY_DESCRIPTION_MAX);
  const directorySearchTool = () => ({
    name: DIRECTORY_SEARCH_NAME,
    title: "Search this connector's tools",
    annotations: { title: "Search this connector's tools", ...SAFE },
    description: `[free] Search this connector's ${directoryServed.length} tools by keyword (for example "forecast", "pdf" or "treasury") and get the best matches, each with its name, what it does, its price from credits and its inputs. Returns { results }.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'What you need, e.g. "hourly forecast" or "read a web page"' },
        limit: { type: "number", description: `Max results (default 10, at most ${directoryServed.length})` },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        results: { type: "array", items: { type: "object", properties: { name: { type: "string" }, title: { type: "string" }, description: { type: "string" }, price: { type: "string" }, inputSchema: { type: "object" } } } },
        matched: { type: "integer" },
        message: { type: "string" },
      },
      required: ["results"],
    },
  });
  const directoryTools = () => directoryServed.map((e) => ({
    name: e.name,
    title: e.title,
    annotations: { title: e.title, ...DIRECTORY_PAID },
    description: directoryListingText(e),
    inputSchema: e.inputSchema,
    outputSchema: flagshipOutputSchemaOf(e.def),
  }));
  const listingFor = (plain, signedIn = false) => {
    if (directory) return withFingerprints(ownStrings([directorySearchTool(), ...directoryTools(), ...accountTools()]), listedPriceOf);
    const base = signedIn ? [...listedTools(true), ...personTools(), ...accountTools()] : listedTools();
    const named = plain ? plainToolText(base.map((t) => ({ ...t, name: plainToolName(t.name) }))) : base;
    return withFingerprints(ownStrings(named), listedPriceOf);
  };
  const signedFingerprints = new Map();

  /** A served loopback answer as a tool result. */
  function answerOf(def, isNamed, r) {
    if (r.bytes) return mcpBinaryResult({ slug: def.slug, bytes: r.bytes, contentType: r.contentType, headers: r.headers });
    const result = r.json !== undefined ? r.json : { text: r.text };
    if (isNamed) return mcpJsonResult(result);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: { slug: def.slug, result } };
  }
  /** A result that is a link and its state, in the shape the called tool lists. */
  function linkResult(def, isNamed, text, state) {
    return { content: [{ type: "text", text }], structuredContent: isNamed ? state : { slug: def.slug, result: state } };
  }
  /** A finished credits job as the result of its task: the answer itself, or a
   *  link where the answer is a file. */
  function creditsJobResult(rec) {
    const { body, chargedMicro, headers = {} } = rec.result || {};
    const url = creditsJobs.urlOf(rec.taskId), def = tools.get(rec.slug)?.def || { slug: rec.slug }, named = rec.named === true;
    const out = mediaOf(body) ? linkResult(def, named, `The result is ready: ${url}`, { status: "succeeded", url }) : answerOf(def, named, { json: body });
    return withSignedReceipt(withCreditsCharge(out, creditsChargeLine(chargedMicro, baseUrl), { envelope: !named }), { status: 200, headers: new Headers(headers) });
  }

  function buildServer(ip, signal, heartbeatToken = null, { skillsCaps = false, reqHeaders = {}, payingCalls = null, quiet = false, grant = null, plainNames = false, largeBody = false, ownTraffic = false, onSearch = () => {} } = {}) {
    // The directory connector lists dotted names only (its host takes them).
    if (directory) { plainNames = false; skillsCaps = false; }
    const plainText = (t) => (plainNames ? plainToolText(t) : t);
    // Per account when signed in, else per address (connectorLimitKey).
    const limitKey = connectorLimitKey(ip, grant);
    const perAccount = isAccountLimitKey(limitKey);
    const server = new Server(
      {
        name: ownServerName(profile?.serverName || "agent402"),
        version: VERSION,
        title: ownNames("Agent402"),
        description: directory ? ownNames(DIRECTORY_SERVER_DESCRIPTION) : ownNames(plainText(mcpServerDescription({ mpp: payWires ? Boolean(payWires.mpp) : mppMethodsSummary().enabled, receipts: receiptsServed(), stock: stockQuoteEnabled(), card: creditsSalesEnabled() }))),
        websiteUrl: baseUrl || MCP_SERVER_WEBSITE,
      },
      {
        cacheHints: MCP_CACHE_HINTS,
        capabilities: {
          tools: {},
          prompts: {},
          // The skills extension requires the base resources capability.
          ...(skillsCaps ? { resources: {} } : {}),
          // MCP Tasks extension (io.modelcontextprotocol/tasks). The 2026-07-28
          // spec has servers advertise extensions in the capabilities returned
          // by `server/discover`; this connector still speaks the initialize
          // handshake, so the same capabilities object is where it goes. Only
          // advertised when the extension is armed AND paid calls are actually
          // possible here - a task only exists to carry a PAID composite run.
          ...((tasks || skillsCaps) ? { extensions: { ...(tasks ? { [TASKS_EXTENSION]: {} } : {}), ...(skillsCaps ? { [SKILLS_EXTENSION]: {} } : {}) } } : {}),
          // MPP transport-mcp "MCP Capability Advertisement": the methods a
          // paid tool call here can be settled with, read from the gates that
          // are actually live. Only when the MPP loopback exists - without it a
          // paid call here cannot be settled at all.
          ...(mppLoopback ? { experimental: { payment: { methods: mcpPaymentMethods() } } } : {}),
        },
        instructions: plainText(grant && !profile?.instructions ? signedInInstructions(baseUrl, { has: (slug) => tools.has(slug), balanceTool: balanceListed() }) : profile?.instructions ? `${profile.instructions}\n${mcpTermsLine(baseUrl)}` : mcpInitializeInstructions(baseUrl, { decide: !!catalog["POST /api/decide"], stock: flagshipSet.has("stock-quote"), mpp: payMpp, x402: payX402, cardConnector: creditsConnectorOn(), card: creditsSalesEnabled(), creditsKey: humanCheckoutEnabled(), mppOffered: payWires ? Boolean(payWires.mpp) : mppMethodsSummary().enabled, receipts: receiptsServed(), tasks: taskTableRows(catalog) })),
      },
    );
    // A plain-names listing (?tool_names=underscore) names every tool in its
    // plain spelling everywhere it answers (plainNamesHandler).
    if (plainNames) {
      const set = server.setRequestHandler.bind(server);
      server.setRequestHandler = (method, handler) => set(method, plainNamesHandler(method, handler));
    }

    // Skill packs are exposed as MCP prompts: each pack becomes a discoverable
    // prompt the client can render in a slash menu (Claude Desktop, Grok Build,
    // etc.). The pack data lives in src/skills.js — same source of truth as
    // the HTML pages at /skills/<slug>. buildPromptMessages does the args
    // substitution + tool-plan rendering, and gets freeSlugs so it can pre-
    // split free vs wallet-only tools for the caller.
    // An app signed in to credits is a person's chat app, which prints every
    // prompt as a row of its own menu: it is listed the everyday ones
    // (PERSON_PROMPTS). prompts/get answers every pack either way.
    server.setRequestHandler("prompts/list", async () => ({
      prompts: (directory ? [] : grant ? SKILL_PACKS.filter((p) => PERSON_PROMPTS.has(p.slug)) : SKILL_PACKS).map((p) => ({
        name: p.slug,
        title: p.title,
        description: p.tagline,
        arguments: (p.promptArgs || []).map((a) => ({
          name: a.name,
          description: a.description,
          required: a.required ?? true,
        })),
      })),
    }));
    server.setRequestHandler("prompts/get", async (req) => {
      const { name, arguments: args = {} } = req.params;
      const pack = directory ? null : SKILL_PACKS.find((p) => p.slug === name);
      // A name the caller got wrong is the caller's error (-32602), not a
      // server fault (-32603): a client retries one and corrects the other.
      if (!pack) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt ${quotedEcho(name)}. List available with prompts/list.`);
      // A prompt shows the first PROMPT_ARG_MAX_CHARS of an argument; one far
      // past that is refused before any of it is read (src/skills.js).
      for (const a of pack.promptArgs || []) {
        const v = args && typeof args === "object" ? args[a.name] : undefined;
        if (typeof v === "string" && v.length > PROMPT_ARG_REFUSE_CHARS) {
          throw new McpError(ErrorCode.InvalidParams, `Prompt argument ${quotedEcho(a.name)} is ${v.length} characters; a prompt shows the first ${PROMPT_ARG_MAX_CHARS} of an argument and takes up to ${PROMPT_ARG_REFUSE_CHARS}.`);
        }
      }
      // Rendered for this mount: an app signed in to credits is told what
      // its balance pays, every other caller that the connector holds no wallet.
      return buildPromptMessages(pack, args, {
        freeSlugs,
        surface: grant ? "credits" : "hosted",
        toolOf: (slug) => tools.get(slug)?.def ?? null,
        creditsPays: (slug) => creditsConnectorPays(tools.get(slug)?.def),
      });
    });

    // Skill files as base resources (src/mcp-skills.js). skills/list and
    // skills/get are answered ahead of the transport, in app.post below.
    if (skillsCaps && skillSet) {
      server.setRequestHandler("resources/list", async (req) => {
        if (req.params?.cursor != null) throw new McpError(ErrorCode.InvalidParams, "Invalid cursor");
        return {
          resources: [...skillSet.fileByUri.values()].map(({ uri, name, title, description, mimeType, size }) => ({ uri, name, title, description, mimeType, size })),
        };
      });
      server.setRequestHandler("resources/read", async (req) => {
        const uri = String(req.params?.uri || "");
        const file = skillSet.fileByUri.get(uri);
        if (!file) throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${uri.slice(0, 200)}`);
        return { contents: [{ uri: file.uri, mimeType: file.mimeType, text: file.text }] };
      });
    }

    server.setRequestHandler("tools/list", async () => ({ tools: listingFor(plainNames, Boolean(grant)) }));

    /** The directory connector's refusal of a call, or null: it answers only
     *  under a grant, only its own listed tools, only their listed inputs,
     *  and takes no payment in the call (credits pay). */
    function directoryCallRefusal(name, rawName, args, meta, g) {
      const refuse = (text) => ({ content: [{ type: "text", text: `${text} Nothing was run or charged.` }], isError: true });
      if (!g) return refuse("This connector answers an app signed in to Agent402 credits only.");
      if (name === DIRECTORY_SEARCH_NAME || name === ACCOUNT_MCP_NAMES.credits_balance) return null;
      const { isNamed, entry } = callTargetOf(name, args);
      const listed = isNamed && entry ? directoryEntryOf(entry.def.slug) : null;
      if (!listed) return refuse(`Unknown tool ${quotedEcho(rawName)}. ${DIRECTORY_SEARCH_NAME} lists this connector's tools.`);
      if (meta && typeof meta === "object" && (Object.hasOwn(meta, "org.paymentauth/credential") || Object.hasOwn(meta, "x402/payment") || metaCarriesPayment(meta))) return refuse(`${listed.name} is paid from this account's credits here; a payment sent in the call is not taken.`);
      const allowed = Object.keys(listed.inputSchema.properties || {});
      const extra = args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args).filter((k) => !allowed.includes(k)) : [];
      if (extra.length) return refuse(`${listed.name} takes ${allowed.length ? allowed.join(", ") : "no inputs"} here; ${extra.slice(0, 5).map((k) => quotedEcho(k, 40)).join(", ")} is not offered on this connector.`);
      return null;
    }
    /** tools.search: keyword search over the directory connector's own tools. */
    function directorySearchResult(args) {
      const q = String(args?.query ?? "").trim();
      const { rows, matched } = searchDirectory(directoryServed, q, args?.limit);
      const results = rows.map(([, e]) => ({ name: e.name, title: e.title, description: e.description, price: directoryPriceLabel(e.def), inputSchema: e.inputSchema }));
      return mcpJsonResult({
        results,
        matched,
        ...(results.length ? {} : { message: q ? `No tool here matched ${quotedEcho(q, 200)}. This connector's tools: ${directoryServed.map((e) => e.name).join(", ")}.` : `${DIRECTORY_SEARCH_NAME} needs a "query": what the tool should do, for example "hourly forecast".` }),
      });
    }

    /** credits.balance: the signed-in grant's own account, read by its key id
     *  and grant id only (never an argument, so no other account is
     *  reachable). Refused with no sign-in; no figure for a key that cannot
     *  pay. Free, writes nothing. */
    async function accountBalanceResult(g) {
      const manage = `${baseUrl}/credits/account`;
      if (!g || !balanceListed()) return { content: [{ type: "text", text: `credits.balance needs this app signed in to Agent402 credits${creditsConnectorOn() ? `: connect ${baseUrl}${CREDITS_CONNECTOR_PATH} and sign in` : ""}.` }], isError: true };
      let acct;
      try { acct = await creditsAccountOf(g); } catch { acct = undefined; }
      if (acct === undefined) return { content: [{ type: "text", text: "The balance could not be read right now; retry shortly." }], isError: true };
      if (!acct || acct.unavailable) return { content: [{ type: "text", text: `The account behind this sign-in cannot pay right now. See ${manage}.` }], isError: true };
      const out = { balanceUsd: acct.balanceUsd, spentTodayUsd: acct.spentTodayUsd, dailyCapUsd: Number(g.capUsd) || 0, day: acct.day };
      // Cents, or the four places a metered debit can leave (never rounded to $0.00); the balance is cut, never more than it holds.
      const usd = (n) => `$${Number(n).toFixed(4).replace(/0{1,2}$/, "")}`;
      return { content: [{ type: "text", text: `Balance ${usd(Math.floor(Number(out.balanceUsd) * 1e4 + 1e-3) / 1e4)}. This app spent ${usd(out.spentTodayUsd)} of its ${usd(out.dailyCapUsd)} daily cap today (UTC ${out.day}). Add credits or change the cap: ${manage}` }], structuredContent: out };
    }

    /** Paid tool over native MPP: loopback to the real paid route.
     *
     *  For the expensive composites this also decides, per request, whether to
     *  answer with a task handle instead of blocking (MCP Tasks extension). The
     *  decision is ours alone - the spec makes the server the sole decider - and
     *  is taken only when the client declared the extension ON THIS REQUEST.
     *
     *  SETTLEMENT IS UNMOVED. The loopback IS the paid request; a task just lets
     *  it outlive the MCP HTTP response that handed back the handle. Money still
     *  settles after the handler, only on a <400, on that same request. A
     *  failed or restart-orphaned run produced no 200 and therefore CANCELLED
     *  settlement. A cancelled or timed-out wait only stops THIS connector
     *  waiting: the paid request runs on and settles on a <400, and a charge
     *  that never reached the buyer is owed in the refund ledger. */
    /** `declaredCapabilities`: the client capabilities THIS message declared
     *  in _meta["io.modelcontextprotocol/clientCapabilities"]. The SDK lifts
     *  that key out of params._meta before a handler runs (on both eras) and
     *  hands it back per message in ctx.mcpReq.envelope, so each call of a
     *  2025-era batch reads its own. */
    async function payOverMpp(entry, reqParams, args, isNamed, ip, signal, declaredCapabilities, tookPayment = () => {}) {
      const meta = reqParams?._meta;
      const credentialHeader = credentialHeaderFromMeta(meta);
      // Same params shaping as the free path (flagship: args IS params;
      // catalog.call: {slug, params} envelope, JSON string or flattened).
      let params = isNamed ? args : args.params;
      if (typeof params === "string") { try { params = JSON.parse(params); } catch { params = {}; } }
      if (!params || typeof params !== "object" || Array.isArray(params)) { const { slug: _drop, ...rest } = args || {}; params = rest && Object.keys(rest).length ? rest : {}; }
      // A job-done email address (src/job-notify.js) is no tool input: it is
      // taken out here, before any loopback carries the input.
      let notifyEmailArg;
      if (Object.hasOwn(params, NOTIFY_EMAIL_FIELD)) { const { [NOTIFY_EMAIL_FIELD]: e, ...rest } = params; notifyEmailArg = e; params = rest; }
      const startedAt = Date.now();
      const idempotencyKey = meta?.[IDEMPOTENCY_KEY_META];

      // The composites, plus every route that runs as a job over HTTP
      // (src/slow-routes.js: the slow ones and the async-capable ones).
      const taskEligible = Boolean(tasks) && (isExpensiveCompositeSlug(entry.def.slug) || Boolean(entry.def.asyncProfile)) && clientDeclaresTasks({ _meta: { [CLIENT_CAPABILITIES_META]: declaredCapabilities } });
      if (taskEligible) {
        const handle = await runAsTask(entry, meta, params, credentialHeader, ip, isNamed, startedAt, idempotencyKey, notifyEmailArg, signal);
        // A task was made: the gate took the payment. A refusal here claimed none.
        if (handle) { if (handle.isError !== true) tookPayment(); return handle; }
        // Fell through: the run finished (or was refused) inside the gate window,
        // so answer synchronously exactly as a blocking call would.
      } else if (credentialHeader && !pushHashOf(credentialHeader) && needsAsyncOrWait(entry.def.asyncProfile, PAID_LOOPBACK_TIMEOUT_MS / 1000)) {
        // A paid run whose budget outlasts this connector's blocking wait
        // cannot be served blocking: the loopback would be cut after the gate
        // passed, the run would settle, and the answer would be owed. The HTTP
        // route refuses the same shape before any gate
        // (src/slow-sync-window.js); so does this, before the loopback, for a
        // client that did not declare the tasks extension on this request.
        // An unpaid call still gets its 402 from the loopback. A Tempo PUSH
        // credential names a transfer that is already final on chain:
        // refused here it would stay unclaimed and unbooked, so it goes to
        // the loopback, where the gate claims it and an answer this
        // connector stops waiting for is booked as owed by the route
        // (src/hangup-settlement.js).
        return { content: [{ type: "text", text: slowCallRefusalText(entry.def) }], isError: true };
      }

      // The paid loopback must end BEFORE this connector's own request
      // deadline. When the deadline won, the transport answered a JSON-RPC
      // -32603 that MCP hosts render as a bare "Error occurred during tool
      // execution", and the loopback was cut mid-flight. Bounded here, the
      // caller gets a tool result naming what happened instead.
      // A first ask offers the x402 wire beside MPP: a flagship's twin is
      // asked in parallel (its PaymentRequired names resource /mcp); any
      // other slug's offer is the PAYMENT-REQUIRED header of the same 402.
      // A long call gets no x402 offer: its signed retry would be refused.
      const x402Target = !credentialHeader && x402Loopback && !isLongCall(entry.def) ? x402TargetOf(entry.def, isNamed) : null;
      const twinAsk = x402Target && x402Target !== entry.def ? x402Offer(x402Target, params, ip, signal) : null;
      let r;
      // A credential rides this replay: it is named (src/mcp-loopback.js), so a
      // settled answer this connector stops waiting for is booked as owed.
      const callId = credentialHeader ? openLoopbackCall(tookPayment) : null;
      try {
        r = await mppLoopback({ def: entry.def, params, credentialHeader, ip, signal, idempotencyKey, timeoutMs: PAID_LOOPBACK_TIMEOUT_MS, heartbeatToken, callId });
        if (credentialHeader && !paymentRefused(r, loopbackCallAccepted(callId))) tookPayment();
        if (callId) closeLoopbackCall(callId);
      } catch (err) {
        // No answer: the credential was presented and may have been taken.
        if (credentialHeader) tookPayment();
        const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
        console.warn(`[mcp] tools/call failed class=${timedOut ? "paid-timeout" : "paid-loopback-error"} tool=${entry.def.slug} after=${Date.now() - startedAt}ms`);
        // The loopback returned no answer to this connector: the connector
        // books the outcome, once (a route that already counted its own
        // outcome is not counted again; one that ends later leaves it here).
        const { routeCounted } = callId ? cutLoopbackCall(callId) : { routeCounted: false };
        onPaidCutoff(entry.def.slug, { statusCode: timedOut ? 504 : 502, errorMessage: timedOut ? "paid loopback timed out" : "paid loopback failed", latencyMs: Date.now() - startedAt, heartbeatToken, routeCounted });
        // "Not charged" is only true when no payment credential rode along:
        // with one, the server-side request may have settled after this
        // connector stopped waiting.
        const paid = Boolean(credentialHeader);
        return {
          content: [{ type: "text", text: connectorCutoffText({
            label: `Agent402 (${entry.def.slug})`, seconds: Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000), paid,
            route: entry.def.route, error: timedOut ? null : (err?.message || err),
          }) }],
          isError: true,
        };
      }
      const x402Required = x402Target && r.status === 402
        ? (twinAsk ? await twinAsk : paymentRequiredFromHeader(r.headers.get("payment-required")))
        : null;
      return withSignedReceipt(translateMppResponse(entry, meta, params, startedAt, isNamed, r, { x402Required }), r);
    }

    /** A paid call under a connector grant: replayed to the slug's own route
     *  with a one-call grant handle beside the loopback marker; the credits
     *  gate holds the price (and the grant's daily cap) before the handler and
     *  debits only a final 200. Blocking only. */
    async function payOverCredits(entry, reqParams, args, isNamed, ip, signal, grant, declaredCapabilities, tookPayment = () => {}) {
      const def = entry.def;
      const asked = paidParamsOf(args, isNamed);
      // A person's chat app gets the provider's default content filter ("auto") unless it asked for another.
      const params = def.discovery?.inputSchema?.properties?.moderation && asked?.moderation === undefined ? { ...asked, moderation: "auto" } : asked;
      const startedAt = Date.now();
      // As the route reads it from the header: surrounding white space is not
      // part of a header's value, and an empty one is no key.
      const idempotencyKey = keyAsHeader(reqParams?._meta?.[IDEMPOTENCY_KEY_META]);
      if (isLongCall(def)) {
        // Outlasts this connector's wait: a job with a link (src/credits-jobs.js),
        // and a task for a client that takes one.
        const job = await creditsJobs.start({ def, params, ip, signal, grant, idempotencyKey, heartbeatToken, named: isNamed });
        if (job.refused) return { content: [{ type: "text", text: `Agent402 (${def.slug}): ${job.refused}` }], isError: true };
        // A job that started holds its price. One the route answered in the
        // window with the credits gate's 401 or 402 was not paid for.
        if (!job.answered || ![401, 402].includes(Number(job.answered.status)) || !paymentRefused(job.answered)) tookPayment();
        if (job.answered) return creditsAnswer(def, isNamed, job.answered, job.chargedMicro);
        const text = creditsJobs.startedText({ def, ...job });
        if (tasks && clientDeclaresTasks({ _meta: { [CLIENT_CAPABILITIES_META]: declaredCapabilities } })) return { ...createTaskResult(job.rec), statusMessage: text };
        return linkResult(def, isNamed, text, { status: "running", url: job.url });
      }
      const callId = openLoopbackCall(tookPayment);
      let noteCharge = null;
      const charge = new Promise((resolve) => { noteCharge = resolve; });
      let r;
      try {
        r = await creditsLoopback({ def, params, ip, signal, idempotencyKey, timeoutMs: PAID_LOOPBACK_TIMEOUT_MS, heartbeatToken, callId, grantHandle: openGrantHandle(grant, { onCharge: noteCharge }) });
        if (!paymentRefused(r, loopbackCallAccepted(callId))) tookPayment();
        // A debited answer whose caller left before it was written is owed.
        // An answer kept under its idempotency key (src/idempotency.js: JSON, within
        // the inline bound, the most a grant's call is kept at) is read again
        // free by the same call, so it is never owed too; a larger one is not
        // kept for a grant's call, so it is booked owed.
        onceCallerDone(signal, (delivered) => {
          // The store's own measure (keptAnswerBytes: the body, wrapped with
          // the model headers it keeps when the answer has them), so an answer
          // the store refuses for those bytes is owed, never left unkept and unowed.
          const keptBytes = !delivered && idempotencyKey && String(idempotencyKey).length <= 256 && r.json !== undefined ? keptAnswerBytes(r.json, (h) => r.headers?.get?.(h) ?? null) : 0;
          const kept = keptBytes > 0 && keptBytes <= IDEM_INLINE_MAX_BYTES;
          if (delivered || kept) closeLoopbackCall(callId); else cutLoopbackCall(callId);
        });
      } catch (err) {
        const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
        tookPayment(); // no answer: the price may have been held and debited
        console.warn(`[mcp] tools/call failed class=${timedOut ? "paid-timeout" : "paid-loopback-error"} wire=credits tool=${def.slug} after=${Date.now() - startedAt}ms`);
        const { routeCounted } = cutLoopbackCall(callId);
        onPaidCutoff(def.slug, { statusCode: timedOut ? 504 : 502, errorMessage: timedOut ? "paid loopback timed out" : "paid loopback failed", latencyMs: Date.now() - startedAt, heartbeatToken, routeCounted });
        return { content: [{ type: "text", text: connectorCutoffText({ label: `Agent402 (${def.slug})`, seconds: Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000), paid: true, route: def.route, error: timedOut ? null : (err?.message || err) }) }], isError: true };
      }
      let chargeTimer = null;
      const taken = r.status < 400 ? await Promise.race([charge, new Promise((resolve) => { chargeTimer = setTimeout(resolve, CHARGE_WAIT_MS, null); })]) : null;
      clearTimeout(chargeTimer);
      return creditsAnswer(def, isNamed, r, taken?.chargedMicro ?? null);
    }

    /** The route's answer to a call paid from credits. */
    function creditsAnswer(def, isNamed, r, chargedMicro) {
      if (r.status === 402) {
        const why = typeof r.json?.error === "string" ? r.json.error : "This call could not be paid from your credits.";
        // The gate's sentence ends by saying nothing was charged, and names the
        // balance page where adding credits is the next step; the page is
        // named here only when the gate's sentence did not.
        const page = `${baseUrl}/credits/account`;
        const said = why.endsWith(CREDITS_NOT_CHARGED_SENTENCE) ? why.slice(0, -CREDITS_NOT_CHARGED_SENTENCE.length).trim() : why;
        return { content: [{ type: "text", text: `Agent402 (${def.slug}): ${said}${said.includes(page) ? "" : ` Your balance, connected apps and caps: ${page}.`} ${CREDITS_NOT_CHARGED_SENTENCE}` }], isError: true };
      }
      if (r.status >= 400) {
        const detail = r.json ? JSON.stringify(withoutPaymentRequired(r.json)) : String(r.text || "").slice(0, 500);
        return { content: [{ type: "text", text: `Agent402 (${def.slug}) HTTP ${r.status}${settledBeforeRun(r.json) ? "" : ` - ${paymentInUseText(r, `your balance at ${baseUrl}/credits/account`) || "not charged"}`}: ${detail}` }], isError: true };
      }
      return withSignedReceipt(withCreditsCharge(answerOf(def, isNamed, r), creditsChargeLine(chargedMicro, baseUrl), { envelope: !isNamed }), r);
    }

    /** The params a paid call replays (flagship: args IS params; catalog.call:
     *  the {slug, params} envelope, a JSON string or flattened). */
    function paidParamsOf(args, isNamed) {
      let params = isNamed ? args : args?.params;
      if (typeof params === "string") { try { params = JSON.parse(params); } catch { params = {}; } }
      if (!params || typeof params !== "object" || Array.isArray(params)) { const { slug: _drop, ...rest } = args || {}; params = rest && Object.keys(rest).length ? rest : {}; }
      return params;
    }

    /** The x402 PaymentRequired a route answers an unpaid call with (its
     *  PAYMENT-REQUIRED header), read over the loopback; null when the route
     *  answers anything else or the read fails. Never throws. */
    async function x402Offer(def, params, ip, signal, { reuse = false } = {}) {
      if (!x402Loopback) return null;
      // A twin's offer is fixed-price and the same for every caller, and so is
      // a fixed-price free tool's at its limit (`reuse`): each is kept per
      // route for OFFER_CACHE_TTL_MS, so a flagship's first ask costs one
      // loopback (the MPP ask), not two, and a client calling past its limit
      // costs no loopback per call. A priced-per-request route is never kept.
      const cacheable = (String(def.route || "").includes(MCP_X402_PREFIX) || reuse) && isFixedPriceDef(def);
      const hit = cacheable ? offerCache.get(def.route) : null;
      if (hit && Date.now() - hit.at < OFFER_CACHE_TTL_MS) return structuredClone(hit.offer);
      if (hit) offerCache.delete(def.route);
      try {
        const r = await x402Loopback({ def, params, ip, signal, timeoutMs: PAID_LOOPBACK_TIMEOUT_MS, heartbeatToken });
        const offer = r.status === 402 ? paymentRequiredFromHeader(r.headers.get("payment-required")) : null;
        if (cacheable && offer) {
          // Bounded: the oldest entry goes first.
          if (offerCache.size >= offerCacheMax) offerCache.delete(offerCache.keys().next().value);
          offerCache.set(def.route, { at: Date.now(), offer: structuredClone(offer) });
        }
        return offer;
      } catch { return null; }
    }

    /** A paid call over the x402 MCP wire: the payment read from
     *  _meta["x402/payment"] is replayed as PAYMENT-SIGNATURE to the route
     *  that prices it (x402TargetOf), which verifies, runs the handler and
     *  settles only a <400 answer. Blocking only: no task, no respond-async.
     *  `read` is readPaymentFromMeta's answer (a refusal, or a payment). */
    async function payOverX402(entry, reqParams, args, isNamed, ip, signal, read, tookPayment = () => {}) {
      const def = entry.def;
      const target = x402TargetOf(def, isNamed);
      const params = paidParamsOf(args, isNamed);
      const startedAt = Date.now();
      // A long call first, whatever the payment reads as: it is never paid
      // here over x402, so no answer to it carries an offer to sign.
      if (needsAsyncOrWait(def.asyncProfile, PAID_LOOPBACK_TIMEOUT_MS / 1000)) {
        const budget = Number(def.asyncProfile?.maxSeconds);
        return { content: [{ type: "text", text: `respond_async_required: ${def.slug} can take up to ${budget} s, longer than this connector waits for a call paid over x402 (${Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000)} s). Call the HTTP route ${def.route} with the header Prefer: respond-async, which answers 202 with a job link. This call was refused before the payment was presented, so nothing was charged.` }], isError: true };
      }
      if (!read.ok) {
        // The payment cannot be used: nothing was sent to any paywall.
        const offer = await x402Offer(target, params, ip, signal);
        return (offer && buildInvalidPaymentResult(offer, { reason: read.reason, message: read.message, outputSchema: listedOutputSchemaOf(def, isNamed) }))
          || { content: [{ type: "text", text: `Agent402 (${def.slug}): ${read.message} - not charged.` }], isError: true };
      }
      const paymentSignature = paymentSignatureHeader(read.payment);
      const idempotencyKey = reqParams?._meta?.[IDEMPOTENCY_KEY_META];
      let r;
      const callId = openLoopbackCall(tookPayment);
      try {
        r = await x402Loopback({ def: target, params, paymentSignature, ip, signal, idempotencyKey, timeoutMs: PAID_LOOPBACK_TIMEOUT_MS, heartbeatToken, callId });
        if (!paymentRefused(r, loopbackCallAccepted(callId))) tookPayment();
        closeLoopbackCall(callId);
      } catch (err) {
        const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
        tookPayment(); // no answer: the payment was presented and may have settled
        console.warn(`[mcp] tools/call failed class=${timedOut ? "paid-timeout" : "paid-loopback-error"} wire=x402 tool=${def.slug} after=${Date.now() - startedAt}ms`);
        const { routeCounted } = cutLoopbackCall(callId);
        onPaidCutoff(def.slug, { statusCode: timedOut ? 504 : 502, errorMessage: timedOut ? "paid loopback timed out" : "paid loopback failed", latencyMs: Date.now() - startedAt, heartbeatToken, routeCounted });
        return {
          content: [{ type: "text", text: connectorCutoffText({
            label: `Agent402 (${def.slug})`, seconds: Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000), paid: true,
            route: def.route, error: timedOut ? null : (err?.message || err),
          }) }],
          isError: true,
        };
      }
      return withSignedReceipt(await translateX402Response(entry, target, params, isNamed, r, ip, signal), r);
    }

    /** The no-offer result for a paid loopback's 402 that records a failed
     *  settle: ANY settle receipt marked success: false, or the paywall's
     *  bare settlement_failed body with no receipt and no offer of its own.
     *  The receipt is one facilitator's answer; it does not say how a settle
     *  fallback asked after it ended (a 5xx, a reset, a failure naming a
     *  transaction), so no receipt here proves that nothing was sent, and
     *  nothing here may be signed again, whatever offer the 402 carries. A
     *  buyer who wants to try again starts a new call. null for every other
     *  answer (a verify refusal carries no receipt and keeps its offer).
     *  `settle` is the decoded PAYMENT-RESPONSE (or null), `body` the 402's
     *  JSON body. */
    /** True for a route answer whose body says its payment was charged: a
     *  payment settled before the run and owed back (src/settle-first-body.js),
     *  or the same settled payment sent again while its charge is read
     *  (resend_pending, idempotent_request_in_flight). No "not charged" line
     *  is written over it. */
    const settledBeforeRun = (json) => !!json && typeof json === "object" && json.charged === true;
    function failedSettleResult(def, r, body, settle) {
      const failed = Boolean(settle) && typeof settle === "object" && settle.success === false;
      const bare = !settle && !r.headers.get("payment-required") && body?.error === "settlement_failed";
      if (!failed && !bare) return null;
      // A settle chain the route answered as not confirmed (retry
      // watch-transaction or check-wallet): the transfer may still land, so
      // it is the pending result with the route's verb and expiry, never
      // "did not settle".
      if (isSettlementUndecided(body, null) && body?.reason === "settlement-unconfirmed") {
        return buildSettlementPendingResult({ label: `Agent402 (${def.slug})`, refusal: body, retryAfterSeconds: r.headers.get("retry-after"), settleResponse: failed ? settle : null });
      }
      return buildSettlementUnprovenResult({ label: `Agent402 (${def.slug})`, refusal: body, settleResponse: failed ? settle : null });
    }

    /** Turn the route's answer to an x402-paid loopback into the MCP result:
     *  a <400 answer is the tool result plus the settle receipt in
     *  _meta["x402/payment-response"]; a settlement not decided yet is the
     *  pending result (no offer); a settle that failed after the handler is
     *  the route's explanation with no offer and none of the tool's output
     *  (failedSettleResult), whatever its receipt reads as; any other 402
     *  (a verify refusal: never settled, no settle receipt) is the
     *  invalid-payment result (a fresh PaymentRequired to sign again); a 5xx
     *  is the route's answer with no offer (the payment was presented); any
     *  other status is an error that was not charged. */
    async function translateX402Response(entry, target, params, isNamed, r, ip, signal) {
      const def = entry.def;
      if (r.status === 402) {
        let settle = null;
        try { settle = r.headers.get("payment-response") ? decodePaymentResponseHeader(String(r.headers.get("payment-response")).trim()) : null; } catch { settle = null; }
        const body = r.json && typeof r.json === "object" ? r.json : {};
        // Settlement not decided yet (a Gateway batched payment still
        // settling, a broadcast not yet confirmed, a verify that never got a
        // verdict): the route's own explanation and no offer, since signing a
        // fresh one could pay twice.
        if (isSettlementUndecided(body, settle)) {
          return buildSettlementPendingResult({ label: `Agent402 (${def.slug})`, refusal: body, retryAfterSeconds: r.headers.get("retry-after"), settleResponse: settle });
        }
        const failedSettle = failedSettleResult(def, r, body, settle);
        if (failedSettle) return failedSettle;
        const offer = paymentRequiredFromHeader(r.headers.get("payment-required")) || await x402Offer(target, params, ip, signal);
        const said = [offer?.error, body.error].find((v) => typeof v === "string" && v.trim() && !/^payment (?:required|rejected)$/i.test(v.trim()));
        // What the route says is wrong with this payment (both amounts, for one
        // that pays too little) goes before the paywall's own bare words.
        const why = typeof body.hint === "string" && body.hint.trim() ? (said && !body.hint.includes(said) ? `${said.replace(/(?<![.\s])[.\s]+$/, "")}. ${body.hint}` : body.hint) : said;
        const out = offer && buildInvalidPaymentResult(offer, { reason: why || "Payment verification failed", outputSchema: listedOutputSchemaOf(def, isNamed) });
        return out || { content: [{ type: "text", text: `Agent402 (${def.slug}): the payment was refused${why ? ` (${String(why).slice(0, 200)})` : ""} - not charged.` }], isError: true };
      }
      if (r.status >= 500) {
        // The route failed after the payment was presented: its own answer
        // and nothing to sign.
        const detail = r.json ? JSON.stringify(withoutPaymentRequired(r.json)) : String(r.text || "").slice(0, 500);
        return buildPaidRouteFailedResult({ label: `Agent402 (${def.slug})`, status: r.status, detail, refusal: r.json });
      }
      if (r.status >= 400) {
        const detail = r.json ? JSON.stringify(withoutPaymentRequired(r.json)) : String(r.text || "").slice(0, 500);
        // A payment settled before the run (src/settle-first-body.js): the
        // route's body says the charge is owed back, so this line does not
        // say "not charged" over it.
        return { content: [{ type: "text", text: `Agent402 (${def.slug}) HTTP ${r.status}${settledBeforeRun(r.json) ? "" : ` - ${paymentInUseText(r) || "not charged"}`}: ${detail}` }], isError: true };
      }
      const receiptHeader = r.headers.get("payment-response");
      if (r.bytes) return withPaymentResponse(mcpBinaryResult({ slug: def.slug, bytes: r.bytes, contentType: r.contentType, headers: r.headers }), receiptHeader);
      const result = r.json !== undefined ? r.json : { text: r.text };
      if (isNamed) return withPaymentResponse(mcpJsonResult(result), receiptHeader);
      return withPaymentResponse({
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: { slug: def.slug, result },
      }, receiptHeader);
    }

    /** The USD a task's lost result is owed at: what the credential signed on
     *  its chain (the quote its 402 minted, premium and floor included), else
     *  the list price priced on the settle receipt's network. */
    function taskPaidUsd(def, credentialHeader, settle) {
      const signed = credentialSignedUsd(credentialHeader);
      if (signed) return signed.usd;
      return paidPriceUsd({ basePriceUsd: toolPriceUsd(def.slug), caip2: settle?.network ?? null });
    }

    /** The push exception a "not charged" line carries for this route: only
     *  where the 402 offers Tempo at all (src/mpp-tempo.js tempoOfferedFor:
     *  not an identity-bound route, not a long-running one), since no other
     *  route can be reached with a Tempo transfer sent before the call. */
    function pushClause(def) {
      return tempoOfferedFor({ identityBound: Boolean(def.identityBound) || isIdentityBoundRoute(def), longRunning: isLongRunningSlug(def.slug) }) ? PUSH_EXCEPTION : "";
    }

    /** The refusal a blocking paid call to a slow route gets ahead of the
     *  loopback (the HTTP route's respond_async_required, in this wire's terms). */
    function slowCallRefusalText(def) {
      const budget = Number(def.asyncProfile?.maxSeconds);
      const wait = Math.round(PAID_LOOPBACK_TIMEOUT_MS / 1000);
      return `respond_async_required: ${def.slug} can take up to ${budget} s, longer than this connector waits for a blocking call (${wait} s). Call it again declaring the MCP tasks extension on the request (_meta["${CLIENT_CAPABILITIES_META}"].extensions["${TASKS_EXTENSION}"]) and the run is handed back as a task handle to poll, or call the HTTP route ${def.route} with the header Prefer: respond-async, which answers 202 with a job link. This call was refused before any payment was taken${pushClause(def)}.`;
    }

    /** Turn a completed loopback response into the MCP answer. Shared by the
     *  blocking path and the task path, so a task result is byte-identical to
     *  what the blocking call would have returned (an ext-tasks MUST). Throws
     *  McpError(-32042) for a payment ask.
     *  Nothing on the paid path calls onServed: the loopback IS a request to
     *  the real route, which books its own sale, analytics row and failure
     *  count once; a second booking here counted every paid call twice. */
    function translateMppResponse(entry, meta, params, startedAt, isNamed, r, { softAsk = true, x402Required = null, stored = false } = {}) {
      if (r.status === 402) {
        const challenges = challengesFromHeader(r.headers.get("www-authenticate"));
        // A credential whose settle failed (the route's PAYMENT-RESPONSE on
        // this 402): the route's explanation and nothing to pay again, as on
        // the x402 wire.
        if (credentialHeaderFromMeta(meta)) {
          let settle = null;
          try { settle = r.headers.get("payment-response") ? decodePaymentResponseHeader(String(r.headers.get("payment-response")).trim()) : null; } catch { settle = null; }
          const body = r.json && typeof r.json === "object" ? r.json : {};
          const failedSettle = failedSettleResult(entry.def, r, body, settle);
          if (failedSettle) return failedSettle;
        }
        if (!challenges.length) {
          // No MPP challenge on the 402 (gates not minting for this route):
          // the x402 offer alone when there is one, else the paid-access
          // instructions rather than an empty ask.
          const x402Only = x402Required ? buildPaymentRequiredResult(x402Required, { lead: walletRequiredLead(entry.def), message: walletRequiredText(entry.def, { x402: true, mpp: false }), outputSchema: listedOutputSchemaOf(entry.def, isNamed) }) : null;
          return x402Only || { content: [{ type: "text", text: walletRequiredText(entry.def, { mpp: false }) }], isError: true };
        }
        const problem = problemOf(r.json);
        // mppx's wire: -32042 (no credential presented) / -32043 (the caller
        // PRESENTED a credential and it was refused) + {httpStatus, challenges,
        // problem?}. The code keys on whether a credential rode in _meta, not on
        // the body: an unpaid 402 may carry a problem-shaped body too. A refused
        // credential's problem says why; a first ask carries only the
        // challenges. Price rides inside each challenge's request.amount.
        const presented = Boolean(credentialHeaderFromMeta(meta));
        // A FIRST ask is answered as a tool result, not a JSON-RPC error:
        // MCP hosts that do not speak MPP show -32042 as a bare "Error occurred
        // during tool execution". The result carries readable instructions, and
        // the same challenges ride in _meta["org.paymentauth/payment-required"],
        // which mppx's McpClient (0.8+) pays exactly like the error. The
        // connector is stateless, so a capability declared at initialize cannot
        // be consulted here. A REFUSED credential keeps -32043, and a caller
        // on the tasks path (which declares that extension per request) keeps
        // -32042, which is how a task records a payment ask.
        if (!presented && softAsk) {
          const mppMeta = { [MCP_PAYMENT_REQUIRED_META]: { httpStatus: 402, challenges, ...(problem ? { problem } : {}) } };
          // Both wires on one result: the x402 PaymentRequired as JSON in the
          // first text block (and as structuredContent where it validates
          // against the tool's listed outputSchema), the MPP challenges
          // unchanged in _meta, the readable text after.
          const both = x402Required ? buildPaymentRequiredResult(x402Required, { lead: walletRequiredLead(entry.def), message: walletRequiredText(entry.def, { x402: true }), mppMeta, outputSchema: listedOutputSchemaOf(entry.def, isNamed) }) : null;
          if (both) return both;
          return {
            content: [{ type: "text", text: walletRequiredText(entry.def) }],
            isError: true,
            _meta: mppMeta,
          };
        }
        // The message is what a host that does not speak MPP shows its user,
        // so a first ask carries every other way to pay, not only the MPP one.
        // Code and data are unchanged: an MPP client reads those, never the text.
        throw new McpError(presented ? MCP_PAYMENT_VERIFICATION_FAILED_CODE : MCP_PAYMENT_REQUIRED_CODE, problem?.detail || `Payment Required: ${walletRequiredText(entry.def)}`, { httpStatus: 402, challenges, ...(problem ? { problem } : {}) });
      }
      if (r.status >= 400) {
        const detail = r.json ? JSON.stringify(withoutPaymentRequired(r.json)) : String(r.text || "").slice(0, 500);
        return { content: [{ type: "text", text: `Agent402 (${entry.def.slug}) HTTP ${r.status}${settledBeforeRun(r.json) ? "" : credentialHeaderFromMeta(meta) && paymentInUseText(r) ? ` - ${paymentInUseText(r)}` : r.status >= 400 && r.status < 500 ? ` - not charged${pushClause(entry.def)}` : `${Boolean(credentialHeaderFromMeta(meta)) && r.status === 502 ? " - settlement normally runs only after a successful handler; check the paying wallet before paying again" : " - not charged (settlement runs only after a successful handler)"}${pushClause(entry.def)}`}: ${detail}` }], isError: true };
      }
      const receipt = receiptFromHeader(r.headers.get("payment-receipt"));
      const receiptMeta = receipt ? { [MCP_RECEIPT_META]: { ...receipt, ...(challengeIdFromMeta(meta) ? { challengeId: challengeIdFromMeta(meta) } : {}) } } : {};
      if (r.bytes) {
        return { ...mcpBinaryResult({ slug: entry.def.slug, bytes: r.bytes, contentType: r.contentType, headers: r.headers }), ...(receipt ? { _meta: receiptMeta } : {}) };
      }
      const result = r.json !== undefined ? r.json : { text: r.text };
      // `stored`: the form a task record keeps (the answer once; its text
      // block is made from structuredContent when tasks/get reads it,
      // storedResultView), so the record holds what the route's ceiling is
      // sized for (src/job-result-ceiling.js), not that twice.
      if (stored) return storedTaskJsonResult(entry.def.slug, result, isNamed, receipt ? receiptMeta : null);
      if (isNamed) return { ...mcpJsonResult(result), ...(receipt ? { _meta: receiptMeta } : {}) };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: { slug: entry.def.slug, result },
        ...(receipt ? { _meta: receiptMeta } : {}),
      };
    }

    /**
     * Start a composite as a task. Returns a CreateTaskResult, or null when the
     * caller should just answer synchronously.
     *
     * The GATE WINDOW is what keeps payment honest. A 402 is decided BEFORE the
     * handler runs (@x402/express verifies first), so it comes back in
     * milliseconds. We therefore start the paid loopback and wait a short window
     * for it to settle one way or the other:
     *   - it resolves inside the window (402, a fast 4xx/5xx, or a quick 200)
     *     -> return null and let the caller answer synchronously, unchanged;
     *   - the window elapses with no response -> the payment gate has passed and
     *     the handler is genuinely running, so a task is the right answer.
     * A task is never minted for a call that has not cleared the paywall, and no
     * work is started twice: the SAME in-flight request becomes the task's run.
     */
    async function runAsTask(entry, meta, params, credentialHeader, ip, isNamed, startedAt, idempotencyKey, notifyEmailArg, callerSignal = null) {
      // A job-done notice (src/job-notify.js): its URL is checked before
      // anything runs, so a refused one refuses the call unpaid.
      let notifyTarget = null;
      if (meta && typeof meta === "object" && meta[NOTIFY_META] !== undefined) {
        try { notifyTarget = await jobNotices().validate(String(meta[NOTIFY_META]), `_meta["${NOTIFY_META}"]`); }
        catch (e) { return { content: [{ type: "text", text: `${mcpAnswerText(e)} Nothing was started and no payment was claimed.` }], isError: true }; }
      }
      // An email notice: the tool argument (taken out of the tool's input) or
      // _meta; one address, never echoed in a result or a log.
      let notifyEmail = null;
      const emailRaw = notifyEmailArg !== undefined ? notifyEmailArg : meta?.[NOTIFY_EMAIL_META];
      if (emailRaw !== undefined) {
        try { notifyEmail = jobNotices().validateEmail(emailRaw, NOTIFY_EMAIL_FIELD); }
        catch (e) { return { content: [{ type: "text", text: `${mcpAnswerText(e)} Nothing was started and no payment was claimed.` }], isError: true }; }
      }
      // Capacity is checked BEFORE anything is spent. Over the ceiling we refuse
      // cheaply rather than starting a run we cannot hand back.
      if (tasks.atCapacity()) {
        return {
          content: [{ type: "text", text: `Agent402 is at capacity for long-running ${entry.def.slug} runs right now - nothing was started and no payment was claimed. Retry shortly.` }],
          isError: true,
        };
      }
      // Room for the run's record is made now, before anything is spent (a
      // full file store gives up finished records, src/mcp-tasks.js
      // makeRoom), so the record can be written once the gate has passed. A
      // store that still cannot keep one refuses nobody: the call is then
      // answered on the blocking path below.
      try { await tasks.hasRoom?.(); } catch { /* the blocking path covers it */ }
      // The memory a large answer (a video, an image) may take is checked
      // before the run starts (src/job-result-ceiling.js), reserved once the
      // paid route is about to run its handler (its payment verified, checked
      // again then: spent, the route refuses the run 503 before its handler,
      // so a refused payment reserves nothing and runs verified together never
      // pass the budget), and given back once its answer is handed over or stored.
      const resultTicket = jobResultTicket(entry.def.slug, params);
      const releaseResult = () => resultTicket?.release();
      if (!resultTicket) {
        return {
          content: [{ type: "text", text: `Agent402 is preparing too many large results right now - nothing was started and no payment was claimed. Retry in ${JOB_RESULT_BUSY_RETRY_SECONDS} seconds.` }],
          isError: true,
        };
      }
      // The run must OUTLIVE this HTTP response, so it gets its own abort
      // controller (the request's signal fires on res "close", which is exactly
      // what returning the handle causes) - and that controller is what
      // tasks/cancel aborts.
      const controller = new AbortController();
      // The handler's stages reach the task record through a progress sink
      // keyed on the loopback (src/job-progress.js). The task does not exist
      // until the gate window passes, so the newest stage waits until then.
      let progressTaskId = null, progressHeld = null;
      const slug = entry.def.slug;
      const withMessage = (patch) => ({
        ...patch,
        ...(patch.stage ? { statusMessage: `Running ${slug}: ${patch.stage}${patch.total ? ` (${patch.done} of ${patch.total} steps done)` : ""}.` } : {}),
      });
      const progressWriter = throttledProgressWriter((patch) => {
        if (!progressTaskId) { progressHeld = patch; return undefined; }
        return tasks.update?.(progressTaskId, withMessage(patch));
      });
      // The handler's start (the gate verified the payment) admits the
      // task's notices (src/job-notify.js); a run the gate refuses after the
      // window sends none. The task id exists only after the window, so the
      // start is held until then.
      let handlerStarted = false;
      const admitNotices = () => { if (progressTaskId) { try { jobNotices().admit(progressTaskId); } catch { /* notices never fail a run */ } } };
      // The route asks the ticket before its handler runs (admitJobRunStart):
      // spent by runs already started, the run is refused 503 there, uncharged.
      const progressSink = registerProgressSink((patch) => { if (patch?.phase === "running") { handlerStarted = true; resultTicket.start(); admitNotices(); } return progressWriter(patch); }, { admit: () => resultTicket.start() });
      const endProgress = () => { progressWriter.cancel(); progressSink.release(); };
      // The run's key: sent on the loopback (the route books it on the sale it
      // makes for this run) and kept on the task record, so a run a restart
      // cuts off is read against its own sale (src/mcp-tasks.js).
      const runKey = newRunKey();
      const run = mppLoopback({
        def: entry.def, params, credentialHeader, ip,
        signal: controller.signal, idempotencyKey, heartbeatToken,
        timeoutMs: tasks.RUN_TIMEOUT_MS, progressKey: progressSink.key, runKey,
      });
      // Never leave an unhandled rejection while the gate window races.
      const settled = run.then((r) => ({ r }), (e) => ({ e }));

      let gateTimer = null;
      const gate = await Promise.race([
        settled,
        new Promise((resolve) => { gateTimer = setTimeout(() => resolve(null), TASK_GATE_MS); }),
      ]).finally(() => { if (gateTimer) clearTimeout(gateTimer); });
      if (gate) {
        // Finished inside the window. Hand the outcome back to the blocking path
        // rather than making the client poll for something already done.
        endProgress();
        releaseResult();
        if (gate.e) throw gate.e;
        return withSignedReceipt(translateMppResponse(entry, meta, params, startedAt, isNamed, gate.r, { softAsk: false }), gate.r);
      }

      // With the state database on, create() resolves once the row is stored
      // (file mode returns the record at once; await is a no-op there).
      // The run's key rides on the record (never on the wire). No payer is
      // recorded: the credential is not verified here, and the sale the route
      // books carries the payer its gate verified.
      const rec = await tasks.create({ slug: entry.def.slug, controller, runKey, caller: ip ? limiterKey(String(ip)) : null });
      if (rec) {
        progressTaskId = rec.taskId;
        if (progressHeld) { const held = progressHeld; progressHeld = null; try { await tasks.update?.(rec.taskId, withMessage(held)); } catch { /* advisory */ } }
      } else endProgress();
      if (!rec) {
        // Durability failed (the store is full or cannot be written), so no
        // handle can be promised. The run has already cleared the paywall: it
        // is never aborted for that. This call stays on the blocking path and
        // hands the run's own answer back, as a client that declared no tasks
        // gets it. Only the caller's own disconnect stops the run, as it
        // stops any blocking call's.
        const stop = () => { try { controller.abort(); } catch { /* already aborted */ } };
        if (callerSignal?.aborted) stop(); else callerSignal?.addEventListener?.("abort", stop, { once: true });
        const late = await settled;
        callerSignal?.removeEventListener?.("abort", stop);
        releaseResult();
        if (late.e) throw late.e;
        return withSignedReceipt(translateMppResponse(entry, meta, params, startedAt, isNamed, late.r, { softAsk: false }), late.r);
      }

      // The notices are held before the completion path is attached, so a run
      // that ends while the email's registration awaits still finds them.
      const notify = notifyTarget ? jobNotices().register(rec.taskId, notifyTarget, { kind: "mcp-task", ttlMs: tasks.TTL_MS }) : null;
      const notifyMail = notifyEmail ? await jobNotices().registerEmail(rec.taskId, notifyEmail, { kind: "mcp-task", ttlMs: tasks.TTL_MS, client: ip }) : null;
      notifyEmail = null;
      if (handlerStarted) admitNotices();

      settled.then(async ({ r, e }) => {
        endProgress();
        if (e) {
          const aborted = e?.name === "AbortError" || e?.name === "TimeoutError";
          let current = null;
          try { current = await tasks.get(rec.taskId); } catch { current = null; }
          if (aborted && current?.status === "cancelled") return; // cancel() already wrote the terminal state
          // No answer came back from the loopback, so no route booked this
          // run's outcome: the connector books it.
          onPaidCutoff(entry.def.slug, { statusCode: 504, errorMessage: aborted ? "task run aborted" : "task run failed", latencyMs: Date.now() - startedAt, heartbeatToken });
          // Never relay an upstream/internal error body to the buyer.
          await tasks.fail(rec.taskId, { code: TASK_INTERNAL_ERROR, message: aborted ? "The connector stopped waiting for the run." : "The run did not complete." },
            `The run's result did not reach this connector. ${PAID_CUTOFF_TEXT}`);
          return;
        }
        let out;
        try {
          out = translateMppResponse(entry, meta, params, startedAt, isNamed, r, { softAsk: false, stored: true });
        } catch (err) {
          // A 402 decided after the gate window (a slow verify). It is a
          // JSON-RPC error on the underlying request, so the task FAILED - and
          // the challenges ride along so the client can pay and call again.
          const code = err instanceof McpError ? err.code : TASK_INTERNAL_ERROR;
          await tasks.fail(rec.taskId, { code, message: (err instanceof McpError ? mcpErrorText(err) : mcpAnswerText(err)) || "Payment required.", ...(err?.data ? { data: err.data } : {}) }, "Payment was required for this call; no payment was claimed.");
          return;
        }
        // The route's signed receipt rides with the stored result (never throws).
        out = withSignedReceipt(out, r);
        // Spec: `failed` is for JSON-RPC errors only. A tool result that
        // completed carrying isError:true is a COMPLETED task whose result says
        // it went wrong (and our text already says "not charged"), so a caller
        // can never mistake it for a silent empty success.
        // A result that cannot be retained books a debt: the x402 settle
        // receipt the 200 carries is the proof (success, chain, payer; the
        // MPP receipt names none of these), at what the credential signed on
        // that chain, never the list price. A Tempo-paid run carries no x402
        // receipt: its proof is built from the Tempo receipt (the transfer
        // hash, the chain) and the sender the credential's own signature
        // proves (src/mcp-mpp.js tempoSettleProof).
        const mppReceipt = receiptFromHeader(r.headers?.get?.("payment-receipt"));
        const settle = settleReceiptFromHeader(r.headers?.get?.("payment-response")) || tempoSettleProof(mppReceipt, credentialHeader);
        // A served 200 passed the gate whatever its progress said.
        if (Number(r?.status) === 200) admitNotices();
        await tasks.complete(rec.taskId, out, { receipt: settle || mppReceipt, priceUsd: taskPaidUsd(entry.def, credentialHeader, settle) });
      }).catch(async (err) => {
        // `settled` never rejects, so this is a throw inside the completion
        // path itself (reading the answer, booking it, writing the record).
        // Left alone it would leave the task "working" until its TTL; it ends
        // failed, with the fault logged here and kept out of the buyer's text.
        endProgress();
        console.error(`[mcp-tasks] completion path threw for ${rec.taskId} (${entry.def.slug}): ${mcpErrorText(err, 200)}`);
        try {
          await tasks.fail(rec.taskId, { code: TASK_INTERNAL_ERROR, message: "The connector could not record the run's result." }, `The run's result could not be recorded by this connector. ${PAID_CUTOFF_TEXT}`);
        } catch { /* a terminal record is never rewritten */ }
      }).finally(releaseResult);

      const created = createTaskResult(rec);
      return notify || notifyMail ? { ...created, _meta: { [NOTIFY_RESULT_META]: { ...(notify || {}), ...(notifyMail || {}) } } } : created;
    }

    // The routing tools answered for a caller that is not our own traffic are
    // counted per surface (onRoutingAnswer, src/stats.js): a result that is
    // not an error, and for catalog.call only a call whose slug resolved to a
    // catalog tool. Counts only: the query, the User-Agent and the address say
    // whether a search is counted (src/ad-audience.js) and are not kept. The
    // outside sellers the answer named go with it (src/listing-activity.js).
    const ROUTING_SURFACES = { "catalog.find": "mcp-catalog-find", "catalog.search": "mcp-catalog-search", "catalog.call": "mcp-catalog-call" };
    // A credits key sent to this address (a bearer, or any other header) pays
    // for nothing here. An answer that asks for payment says so and names what
    // does read one; the key itself is never repeated.
    const keySent = !grant && creditsKeyInHeaders(reqHeaders);
    const withKeyNotice = (out) => {
      if (!keySent || out?.isError !== true || !Array.isArray(out.content)) return out;
      return { ...out, content: [...out.content, { type: "text", text: creditsKeyNotRead(baseUrl) }] };
    };
    // An Idempotency-Key header on the request is not read for a tool call
    // (the call's own _meta key is). A paid call that came with the header and
    // no key of its own says so in its result, so no caller takes a repeat for
    // protected: one more text block after the answer's own, and a _meta
    // field for a client that reads fields. The call itself is never refused
    // or changed for it, and a fault here leaves the result as it was.
    const idempotencyHeaderSent = keyAsHeader(Array.isArray(reqHeaders?.["idempotency-key"]) ? reqHeaders["idempotency-key"][0] : reqHeaders?.["idempotency-key"]) !== undefined;
    const withIdempotencyHeaderNotice = (reqParams, out) => {
      try {
        if (!idempotencyHeaderSent || !out || typeof out !== "object" || Array.isArray(out)) return out;
        if (keyAsHeader(reqParams?._meta?.[IDEMPOTENCY_KEY_META]) !== undefined) return out;
        const meta = out._meta && typeof out._meta === "object" && !Array.isArray(out._meta) ? out._meta : {};
        return {
          ...out,
          ...(Array.isArray(out.content) ? { content: [...out.content, { type: "text", text: idempotencyHeaderNotRead(baseUrl) }] } : {}),
          _meta: { ...meta, [IDEMPOTENCY_HEADER_META]: { applied: false, useMeta: IDEMPOTENCY_KEY_META } },
        };
      } catch { return out; }
    };
    // Whether a tool matched each catalog.find, for the count by topic once it is answered (onSearch).
    const matchedOf = new WeakMap();
    const countedCall = (handler) => async (req, ctx) => {
      const out = withKeyNotice(await handler(req, ctx));
      try {
        const name = resolveListedName(req.params?.name);
        const surface = Object.hasOwn(ROUTING_SURFACES, name) ? ROUTING_SURFACES[name] : null;
        if (surface && !ownTraffic && out && !out.isError && (name !== "catalog.call" || callTargetOf(name, req.params?.arguments || {}).entry)) onRoutingAnswer(surface, { query: req.params?.arguments?.query ?? req.params?.arguments?.task, ua: reqHeaders["user-agent"], address: ip, ...(recordOptOut(req.params?.arguments?.record) ? {} : { sellers: out.structuredContent?.relatedSellers }) });
        if (name === "catalog.find" && matchedOf.has(req) && !ownTraffic && out && !out.isError && !recordOptOut(req.params?.arguments?.record)) onSearch(String(req.params.arguments?.task ?? req.params.arguments?.query ?? ""), matchedOf.get(req));
      } catch { /* a tally never fails a call */ }
      return out;
    };
    server.setRequestHandler("tools/call", countedCall(async (req, ctx) => {
      const { name: rawName, arguments: args = {} } = req.params;
      const name = resolveListedName(rawName);
      // The ad for a catalog.search or catalog.find answer (src/sponsored-listing.js),
      // chosen after the organic rows and written in its own list, or null.
      const adFields = (q, organicSlugs, weakAnswer, rowFields) => {
        if (!adsOnNow() || sponsoredOptOut(args?.sponsored)) return null;
        try { return sponsoredFor({ query: q, organicSlugs, weak: weakAnswer, rowFields, surface: "mcp", count: !ownTraffic, bySlug: (slug) => tools.get(slug)?.def || null }); } catch { return null; }
      };
      const overBound = toolInputBoundRefusal(rawName, args, maxToolInputElements);
      if (overBound) throw new McpError(ErrorCode.InvalidParams, overBound);
      if (directory) {
        const refusal = directoryCallRefusal(name, rawName, args, req.params?._meta, grant);
        if (refusal) return refusal;
        if (name === DIRECTORY_SEARCH_NAME) return directorySearchResult(args);
      }
      // A message over the global 100 KB parser's limit reaches a catalog tool
      // only (catalog.call or a flagship by name; below, a free one only when
      // it declares largeInput): the connector's own tools (search, find,
      // describe, wishes, sellers) read short text, so their work stays
      // bounded by what a 100 KB message carries, whatever the tool name.
      if (largeBody && !callTargetOf(name, args).entry) {
        return { content: [{ type: "text", text: `This message is larger than ${MCP_FREE_BODY_MAX_KB} KB, and ${quotedEcho(rawName)} takes an input of up to ${MCP_FREE_BODY_MAX_KB} KB. Nothing was run or charged.` }], isError: true };
      }
      // A call the transport left off the request count (payingCallOf, the
      // same read) is counted as a refused payment when its request ends,
      // unless a paywall took its payment first: `tookPayment` says so, once.
      let told = false;
      const tookPayment = payingCalls && payingCallOf({ method: "tools/call", params: req.params }, grant) ? () => { if (!told) { told = true; payingCalls.taken(); } } : () => {};
      if (scoped && HIDDEN_WHEN_SCOPED.has(name)) {
        return { content: [{ type: "text", text: `${rawName} is not available on ${path} - this endpoint serves one product (${[...flagshipSet].map(mcpNameOf).join(", ")}). The full catalog connector is ${baseUrl}/mcp.` }], isError: true };
      }
      try {
        if (name === ACCOUNT_MCP_NAMES.credits_balance) return await accountBalanceResult(grant);
        if (name === "catalog.search") {
          // Funnel stage 1 (discovery) — same event the HTTP discovery
          // surfaces emit in server.js; env-gated no-op without PostHog.
          capturePostHogDiscovery({ surface: "mcp:catalog.search" });
          const q = String(args.query ?? "").trim();
          const { rows: results, weak, matched, notOffered } = searchTools(q, args.limit, Boolean(grant));
          // Multi-tool workflows that match the same query — surface them so an
          // agent asking "audit a domain" sees the whole security-audit pack
          // (callable in ONE payment via skill-<slug>, or step-by-step via
          // prompts/get) alongside the tools.
          const workflows = rankSkillPacks(q, { k: 2, baseUrl, toolPriceUsd, toolFree: (slug) => freeSlugs.has(slug) });
          // Weak/empty match: nudge toward request_tool instead of a dead
          // end. No wish recorded here: a browse of the catalog is not a
          // task-intent signal; the explicit request_tool call (or find_tool's
          // find-miss capture) is the actual demand signal.
          // A seller looking itself up (src/seller-lookup.js): a host or payTo
          // address on any answer, a name only on a weak match.
          let seller = null;
          if (q) { try { seller = sellerLookupBlock(q, { baseUrl, miss: weak }); } catch { seller = null; } }
          if (!results.length && !workflows.length) {
            return mcpJsonResult({
              results: [],
              // A caller that passed no query is told which argument to pass,
              // not shown an empty string in quotes.
              message: !q
                ? `catalog.search needs a "query" argument: what the tool should do (for example "convert miles to kilometers"). Full catalog: ${baseUrl}/tools. ${WISH_HINT_TEXT}`
                : seller
                  ? `No tools matched ${quotedEcho(q, 200)}. It names a seller in the index; its verdict: ${seller.verdict}`
                  : `No tools matched ${quotedEcho(q, 200)}. Full catalog: ${baseUrl}/tools. ${WISH_HINT_TEXT}`,
              hint: seller ? sellerHint(seller) : WISH_HINT_TEXT,
              ...(seller ? { seller } : {}),
            });
          }
          return withAdResult({
            ...(boardMcp()?.field({ grant }) || {}),
            results,
            // THE CEILING HAS TO ANNOUNCE ITSELF, and on this surface most of
            // all: the consumer is an agent, which reads fields and not prose.
            // `limit: 50` silently served 10 rows and the envelope carried
            // nothing to separate "ten tools can do this" from "ten is our
            // maximum" - the same silence that had a seller's checker read one
            // page of /api/index as the whole index (2026-09-22). /api/find and
            // /api/route grew topMax the same day; the two MCP tools serving
            // the identical rankings to agents did not.
            limitMax: SEARCH_LIMIT_MAX,
            ...partialFields(matched, results.length),
            ...clampFields(args.limit, SEARCH_LIMIT_MAX, "limit"),
            ...(workflows.length ? { workflows, workflowsUsage: "One call: catalog.call { slug: 'skill-' + workflows[i].slug, params: { …promptArgs } } (or POST workflows[i].route) runs every step for the single price in workflows[i].price. To orchestrate the steps yourself instead: prompts/get { name: workflows[i].promptName, arguments: { …promptArgs } } - that bills each underlying tool separately." } : {}),
            ...(weak ? { weakMatches: true } : {}),
            // A part of the task no tool here does (src/find-scope.js).
            ...(notOffered ? { notOffered } : {}),
            ...(seller ? { seller, ...(weak ? { hint: sellerHint(seller) } : {}) } : weak ? { hint: WISH_HINT_TEXT } : notOffered ? { hint: notOfferedHint(notOffered, "demand.request") } : {}),
            usage: 'catalog.call {"slug": …, "params": …}',
            ...(adFields(q, results.map((r) => r.slug), weak || Boolean(seller), (row, def) => ({
              slug: def.slug,
              price: def.price,
              access: grant ? signedInAccess(def, tools.get(def.slug)?.free) : tools.get(def.slug)?.free ? "free here (rate-limited)" : creditsConnectorPays(def) ? `paid (USDC via x402 / MPP - agent402-mcp with AGENT_KEY, or a prepaid credits key${creditsKeyQualifier()} as AGENT402_CREDITS_KEY)` : "paid (USDC via x402 / MPP from a wallet - agent402-mcp with AGENT_KEY; credits do not pay for this tool)",
              description: rowSummary(describedFor(def.description, Boolean(grant))),
              inputSchema: schemaOf(def),
            })) || {}),
          });
        }
        if (name === "catalog.find") {
          capturePostHogDiscovery({ surface: "mcp:catalog.find" });
          const taskStr = String(args.task ?? args.query ?? "");
          const r = findTools(catalog, taskStr, { k: args.limit, baseUrl, powSlugs: freeSlugs });
          // A question about how to call a tool names no task (src/find.js
          // usageQuestion): a worked sample answers it, and it is not a find-miss.
          matchedOf.set(req, searchMatched(r));
          if (r.usageQuestion) {
            const sm = r.usageQuestion.sample;
            return mcpJsonResult({
              task: taskStr,
              results: [],
              message: "This asks how to call a tool and names no task. Send catalog.find the task itself (what the tool should do): every result carries callWith (the catalog.call arguments), example and required. The sample below is a worked call.",
              ...(sm ? { sample: { slug: sm.slug, price: sm.price, callWith: { name: META_MCP_NAMES.call_tool, arguments: { slug: sm.slug, params: r.usageQuestion.sample.callExample?.body ?? r.usageQuestion.sample.callExample?.query ?? {} } }, required: sm.required } } : {}),
            });
          }
          // Seller bridge (same as /api/find): a seller-name task points at
          // the indexed seller and the router instead of missing silently.
          let relatedSellers;
          try {
            const rel = findRelatedSellers(taskStr, routableSellerSummaries());
            if (rel.length) relatedSellers = rel.map((x) => ({ ...x, sellerInfo: `${baseUrl}/api/index?seller=${encodeURIComponent(x.host)}`, routeAcross: `${baseUrl}/api/route?q=${encodeURIComponent(taskStr)}&include=external` }));
            // The seller's free preview link, as /api/find serves it (src/seller-free-preview.js): display only, added after the rows are chosen.
            if (relatedSellers) relatedSellers = withFreePreviews(relatedSellers, { sellerOf: (r) => r?.origin || null });
          } catch { /* best-effort */ }
          const results = r.results.map((t) => ({
            slug: t.slug,
            price: t.price,
            ...(t.quoted === true ? { quoted: true, fromUsd: t.fromUsd } : {}),
            access: t.computePayable ? "free here (rate-limited)" : grant && creditsConnectorPays(tools.get(t.slug)?.def) ? "paid from credits: catalog.call runs it" : grant ? "not payable from credits" : unsignedPaidAccess(tools.get(t.slug)?.def),
            // Discovery up top: same ordering as /api/find — the answer to
            // "how do I call this" (callWith / example / required) should be
            // visible before the verbose description/schema fields. `required`
            // is always an array so callers can scan without a guard.
            callWith: { name: META_MCP_NAMES.call_tool, arguments: { slug: t.slug, params: t.example ?? {} } },
            example: t.example,
            required: Array.isArray(t.required) ? t.required : [],
            inputSchema: t.inputSchema,
            description: rowSummary(describedFor(t.description, Boolean(grant))),
            ...(t.reversed ? { reversed: true } : {}),
            // What a successful answer holds (src/paid-answer-contract.js; on a listed tool while its switch is on).
            ...paidAnswerContractField(tools.get(t.slug)?.def, { baseUrl }),
          }));
          // Weak/empty match: this IS a task-intent signal (unlike
          // search_tools' browsing), so capture it as a
          // find-miss wish — fire-and-forget, rate-limit exempt, never
          // blocks the response.
          // A capability gap phrased in English never cleared the score floor,
          // so this signal only ever captured gibberish. The rarest-term check
          // is what makes a genuine miss observable.
          const weak = !searchMatched(r);
          // Free multi-step sketch (src/plan-sketch.js), the same one /api/find
          // returns: each named step ranked by this search, no model call.
          let plan = null;
          // record: false keeps nothing; a search whose words were kept says so.
          const noRecord = quiet || recordOptOut(args.record);
          let kept = false;
          const keep = (need) => { try { if (recordWish({ need, source: "find-miss", ip }).recorded) kept = true; } catch { /* best-effort */ } };
          const recordFields = () => (kept ? recordedFields(baseUrl) : recordOptOut(args.record) ? { recorded: false } : {});
          try {
            const d = catalog["POST /api/decide"];
            plan = buildPlanSketch(taskStr, {
              rank: (task) => findTools(catalog, task, { k: 3, baseUrl, powSlugs: freeSlugs }),
              weakScore: FIND_WEAK_SCORE,
              upgrade: d ? decideUpgradeOffer({ next: "decide.execute" }) : null,
              executable: Boolean(catalog["POST /api/decide/execute"]),
            });
          } catch { plan = null; }
          if (plan) matchedOf.set(req, searchMatched({ ...r, plan }));
          // The capability bridge (the same one /api/find runs): a task no tool
          // of ours does, that an indexed outside seller does, is handed the
          // router link instead of a wish. `externalServes(task)` is the
          // server's own check (src/server.js), absent on a mount without one.
          // A seller looking itself up (name, host or payTo address; the same
          // block /api/find carries, src/seller-lookup.js): a name is read
          // only on a miss, and a lookup is not demand, so it records no wish.
          let seller = null;
          if (!plan) { try { seller = sellerLookupBlock(taskStr, { baseUrl, miss: weak }); } catch { seller = null; } }
          const sellerFields = seller ? { seller, ...(relatedSellers || !weak ? {} : { hint: sellerHint(seller) }) } : null;
          if (seller && weak && !relatedSellers) for (const row of results) row.weak = true;
          let routeAcross = null;
          // Null when the outside sellers could not be read: no wish is recorded then.
          let served = false;
          if (weak && !plan && !relatedSellers && !seller && taskStr.trim() && typeof externalServes === "function") {
            try { served = await externalServes(taskStr); if (served) routeAcross = `${baseUrl}/api/route?q=${encodeURIComponent(taskStr)}&include=external`; } catch { served = null; }
          }
          const routeFields = routeAcross ? { weakMatches: true, hint: ROUTE_ACROSS_HINT, routeAcross } : null;
          // A miss marks its rows as /api/find does, so a caller that reads only
          // the rows does not pay for one.
          if (weak && !plan) for (const row of results) row.weak = true;
          if (plan) {
            for (const st of plan.steps) {
              if (st.match === "strong") continue;
              // An operator's own search (a valid X-Operator-Token) is not demand.
              if (!noRecord) keep(st.task);
            }
          } else if (weak && taskStr.trim() && !relatedSellers && !seller && !routeAcross && served !== null && !noRecord) {
            keep(taskStr.trim());
            // A part not offered is also recorded in our own words (one cluster).
            for (const n of r.notOffered || []) try { recordWish({ need: n.need, source: "find-miss", ip }); } catch { /* best-effort */ }
          } else if (!weak && r.notOffered?.length && !noRecord) {
            // The rows do the rest; the part no tool here does is the need,
            // unless an indexed seller sells it or the sellers could not be read.
            // The answer does not wait for that read.
            const needs = r.notOffered.map((n) => n.need);
            void (async () => {
              for (const need of needs) {
                // A mount with no outside-seller read records nothing here.
                if (typeof needServedElsewhere !== "function") return;
                let elsewhere = null;
                try { elsewhere = await needServedElsewhere(need); } catch { elsewhere = null; }
                if (elsewhere === false) try { recordWish({ need, source: "find-miss", ip }); } catch { /* best-effort */ }
              }
            })();
          }
          if (plan && !results.length && !r.packs?.length) {
            return mcpJsonResult({ task: taskStr, results: [], plan, ...recordFields(), usage: "Run each plan step with catalog.call { slug, params } in order." });
          }
          if (!results.length && !r.packs?.length) {
            return mcpJsonResult({
              task: taskStr,
              results: [],
              message: routeAcross ? `No tool here does ${quotedEcho(taskStr, 200)}; an indexed outside seller does: ${routeAcross}` : seller ? `No tool matched ${quotedEcho(taskStr, 200)}. It names a seller in the index; its verdict: ${seller.verdict}` : `No tool matched ${quotedEcho(taskStr, 200)}. Browse the catalog: ${baseUrl}/tools. ${WISH_HINT_TEXT}`,
              ...(routeFields || sellerFields || (weak && !relatedSellers ? { hint: WISH_HINT_TEXT } : {})),
              ...recordFields(),
            });
          }
          return withAdResult({
            ...(boardMcp()?.field({ grant }) || {}),
            task: r.query,
            results,
            // findTools already computes and publishes these on /api/find; this
            // envelope rebuilt itself row by row and dropped both, so the HTTP
            // caller learned the ranking was cut and the agent did not. Passed
            // through rather than recomputed, so the two surfaces cannot drift.
            topMax: r.topMax,
            truncated: !!r.truncated,
            returned: results.length,
            // Passed THROUGH from findTools, never recomputed here: recomputing
            // is how the HTTP caller learned the ranking was cut and the agent
            // did not. `matched` is the number an agent concluding "no tool
            // exists for this" has to see.
            matched: r.matched,
            complete: r.complete,
            ...(r.packs?.length ? { workflows: r.packs, workflowsUsage: "One call: catalog.call { slug: 'skill-' + workflows[i].slug, params: { …promptArgs } } (or POST workflows[i].route) runs every step for the single price in workflows[i].price. To orchestrate the steps yourself instead: prompts/get { name: workflows[i].promptName, arguments: { …promptArgs } } - that bills each underlying tool separately." } : {}),
            ...(relatedSellers ? { relatedSellers, ...(relatedSellers.some((x) => x.freePreview) ? { freePreviewNote: FREE_PREVIEW_NOTE } : {}) } : {}),
            ...(plan ? { plan } : {}),
            // The stated conversion direction and whether any tool serves it (src/find.js).
            ...(r.direction ? { direction: r.direction } : {}),
            ...(weak && !plan ? { weakMatches: true } : {}),
            ...(r.notOffered?.length ? { notOffered: r.notOffered } : {}),
            ...(routeFields || sellerFields || (weak && !relatedSellers && !plan ? { hint: WISH_HINT_TEXT } : !weak && r.notOffered?.length ? { hint: notOfferedHint(r.notOffered, "demand.request") } : {})),
            ...recordFields(),
            usage: grant ? "Run catalog.call with the chosen {slug, params}. Paid tools are paid from credits." : `Run catalog.call with the chosen {slug, params}. Free results execute here; paid tools are ${inCallWires ? `payable here, in the call, over ${inCallWires}, or` : "paid"} via the agent402-mcp npm server (a wallet, or a prepaid credits key${creditsKeyQualifier()}).`,
            ...(adFields(taskStr, results.map((x) => x.slug), weak || Boolean(plan || relatedSellers || seller || routeAcross), (row, def) => ({
              slug: def.slug,
              price: def.price,
              access: tools.get(def.slug)?.free ? "free here (rate-limited)" : grant && creditsConnectorPays(def) ? "paid from credits: catalog.call runs it" : grant ? "not payable from credits" : unsignedPaidAccess(def),
              callWith: { name: META_MCP_NAMES.call_tool, arguments: { slug: def.slug, params: row?.example ?? {} } },
              inputSchema: row?.inputSchema,
              description: rowSummary(describedFor(def.description, Boolean(grant))),
            })) || {}),
          });
        }
        if (name === "board.post" || name === "board.mine") {
          // The request board: fixed fields in, a labeled answer out. Nothing a stranger wrote is returned outside the fence.
          // With the board off (or on a scoped connector) the name falls through and is answered as any unknown tool.
          const boardTools = boardMcp();
          if (boardTools) {
            try {
              const out = name === "board.post" ? await boardTools.post(args, { grant, ip, headers: reqHeaders }) : await boardTools.mine(args, { grant, ip });
              return mcpJsonResult(out, `${BOARD_DATA_LEAD}\n${fencedSellerData(out)}`);
            } catch (err) {
              return { content: [{ type: "text", text: mcpAnswerText(err) }], isError: true };
            }
          }
        }
        if (name === "demand.request") {
          // The other half of the wish loop: an explicit "I needed something
          // you don't have" signal, same recordWish path as POST /api/wish
          // (source "mcp" instead of "api") — rate-limited per-IP/global,
          // clustered by normalized text, surfaced at GET /api/wishes.
          try {
            const result = recordWish({ need: args.need, context: args.context, source: "mcp", ip });
            return mcpJsonResult(result.recorded ? { ...result, ...recordedFields(baseUrl) } : result);
          } catch (err) {
            return { content: [{ type: "text", text: mcpAnswerText(err) }], isError: true };
          }
        }
        if (name === "server.describe") {
          capturePostHogDiscovery({ surface: "mcp:about" });
          const install = mcpInstallHints(baseUrl);
          const frontDoor = frontDoorJson(catalog, baseUrl);
          // The featured tools (src/front-door-copy.js), each by its MCP name
          // or slug, a group with none in this catalog left out.
          const catalogSlugs = new Set(Object.values(catalog).map((d) => d && d.slug));
          const featured = FEATURED_TOOLS.map(([label, slugs]) => [label, slugs.filter((x) => catalogSlugs.has(x))]).filter(([, slugs]) => slugs.length)
            .map(([label, slugs]) => `${label} (${slugs.map((x) => (flagshipSet.has(x) ? mcpNameOf(x) : `slug ${x}`)).join(", ")}${slugs.some((x) => Object.values(catalog).some((d) => d && d.slug === x && d.modelBacked === true)) ? ", model-backed" : ""})`);
          const featuredLine = featured.length ? `Start with ${featured.length > 1 ? `${featured.slice(0, -1).join(", ")} and ${featured[featured.length - 1]}` : featured[0]}.` : "";
          return mcpJsonResult({
            // The front door leads (src/front-door.js): the same block
            // /llms.txt and /agents.md open with (the unpaid 402 body carries
            // its access line and guide link only with FRONT_DOOR_402=on).
            // startHere.firstJob (kept for clients that read it) opens with
            // the same first-call sentence, so the answer has one first call.
            frontDoor,
            service: baseUrl,
            connector: grant ? `signed in to credits: paid tools are paid from this account's balance, under a daily cap (${baseUrl}/credits/account)` : "hosted free tier (authless)",
            // The hosted company on the hosted service; this server's operator
            // (or the sentence that it is run by its operator) anywhere else.
            maintainer: isHostedService(baseUrl) ? "Havok Holdings LLC" : operatorIdentity(baseUrl).name || operatorIdentity(baseUrl).sentence,
            // The front door's lead (src/front-door-copy.js): the card only
            // while credits are on sale; the connector sign-in named first.
            lead: frontDoorLead({ mpp: mppMethodsSummary().enabled }),
            ...(!grant && cardPaySentence(baseUrl) ? { payByCard: cardPaySentence(baseUrl) } : {}),
            positioning: `${leadSentence({ mpp: mppMethodsSummary().enabled, receipts: receiptsServed() })} ${SUPPORT_LINE} It is the applied layer of Agentic Finance: software agents that pay and get paid on their own, per request, ${mppMethodsSummary().enabled ? "over the two open wires - x402 and MPP (Machine Payments Protocol) - both answered on the same 402" : "over x402"}. Definition + glossary: ${baseUrl}/agentic-finance, ${baseUrl}/glossary.`,
            // Flagship-first positioning: the front door's first call,
            // evergreen 500+ catalog, models and reports named beside the tools.
            startHere: {
              firstJob: `${frontDoor.firstCall}${catalog["POST /api/decide"] ? " A job with more than one step: call decide.plan, then decide.execute (the plan fee is credited toward the run)." : ""} Otherwise catalog.find with your task. ${featuredLine} Then the metered model gateway on four wires (OpenAI chat, OpenAI Responses, Anthropic Messages, Gemini; /v1/metered, model-backed), deterministic utilities (no model in that serving path) and finished report products (model-backed). Flagship tools first, 500+ long-tail tools via catalog.find / catalog.search / catalog.call.`,
              flagships: [...flagshipSet].map((slug) => ({
                mcpName: mcpNameOf(slug),
                slug,
                price: tools.get(slug).def.price,
                ...quotedFields(tools.get(slug).def),
                access: tools.get(slug).free ? "free here" : grant && creditsConnectorPays(tools.get(slug).def) ? "paid from credits" : inCallWires ? `paid: payable here over ${inCallWires}, or with a wallet on the npm server` : creditsSalesEnabled() ? `paid: with a credits key (bought by ${creditsPayPhrase()}), or from a wallet, on the npm server` : "wallet required on this hosted connector",
              })),
              llmGateway: `Call a model at ${baseUrl}/v1/metered/chat/completions, the default (also /v1/metered/messages and /v1/metered/responses; model-backed, from ${meteredFromPrice()} a call). ${meteredQuoteSentence().replace(/`/g, "")} No API key: a funded wallet IS the account. ${flatTiersLine().replace(/`/g, "")} Reach the gateway via catalog.call (slugs v1-chat-metered, v1-chat-nano, v1-chat-auto, v1-embeddings) on the npm server.`,
              freeTier: `${freeCount} pure-CPU tools run free right here with no wallet - payable with ~milliseconds of proof-of-work CPU (discover via catalog.find / catalog.search).`,
            },
            install,
            tools: tools.size,
            toolsEvergreen: "500+",
            freeHere: freeCount,
            // needPayment: every tool that is not free here, paid by card
            // (credits) or from a wallet. walletOnly is the same number under
            // its older name, kept for clients that read it.
            needPayment: tools.size - freeCount,
            walletOnly: tools.size - freeCount,
            rateLimit: RATE_LIMIT_COPY,
            workflows: {
              count: SKILL_PACKS.length,
              usage: "prompts/list → prompts/get { name: '<slug>', arguments: { … } } - same slugs as below.",
              // Only while this connector serves them (MCP_SKILLS, src/mcp-skills.js).
              ...(skillSet ? { skills: `Each workflow is also an Agent Skill (MCP Skills extension): skills/list, then resources/read ${skillUriOf("<slug>")}. A host that loads skills from MCP servers offers them by name.` } : {}),
              items: SKILL_PACKS.map((p) => ({
                slug: p.slug,
                title: p.title,
                toolCount: (p.toolSlugs || []).length,
                tagline: p.tagline,
              })),
            },
            ...(capDroppedSentence() ? { capDropped: capDroppedSentence() } : {}),
            paidAccess: `${cardPaySentence(baseUrl) ? `${cardPaySentence(baseUrl)} From a wallet: every` : "Every"} tool, no rate limit: pay per call in ${RAILS_PAREN} via the x402 protocol - npx agent402-mcp with AGENT_KEY (EVM) and/or SOLANA_AGENT_KEY (Solana), or a prepaid credits key${creditsKeyQualifier()} (AGENT402_CREDITS_KEY), or any x402 HTTP client - or over MPP (Machine Payments Protocol) with an mppx client, settling USDC on Base/Celo or ${tempoCurrencyPhrase()} natively on Tempo. Paying from a wallet needs no signup and no API key; most tools ${TYPICAL_PRICE_RANGE.text} per call${gatewayRange ? `, LLM gateway tiers ${gatewayRange}` : ""}, multi-tool skill packs ${PACK_PRICE_RANGE.text}.${creditsSalesEnabled() ? ` Prepaid credits are sold by ${creditsPayPhrase()} at ${baseUrl}/credits.` : ""}`,
            ...(sellersListed ? { ecosystem: "Call sellers.list to see which x402 sellers (any wallet, not just this host) are settling the most USDC (primarily on Base) in the last 24h, or sellers.list with wire=mpp for MPP sellers ranked by on-chain USDC.e transfers on Tempo - discovers the live economy beyond this catalog." } : {}),
            missingATool: "Call demand.request (or POST /api/wish) with what you needed. We cluster and track demand - repeated requests get built.",
            docs: `${baseUrl}/llms.txt`,
            toolFingerprints: `${baseUrl}${path}${FINGERPRINTS_SUBPATH}${grant ? "?signed_in=1" : ""}`,
            // Dated catalog changes (src/catalog-changes.js): a URL, not a
            // listed tool, so the connector's tool list stays its set.
            catalogChanges: `${baseUrl}${CATALOG_CHANGES_PATH}`,
          });
        }
        if (name === "decide.feedback" && decideFeedback) {
          try { return mcpJsonResult(await decideFeedback(args, { ip })); }
          catch (err) { return { content: [{ type: "text", text: err.statusCode && err.statusCode < 500 ? mcpErrorText(err) : "feedback failed" }], isError: true }; }
        }
        if (name === "sellers.list" && sellersListed && args.wire === "mpp") {
          // The MPP leaderboard (src/mpp-leaderboard.js) - same row discipline
          // as the x402 branch below: token-cheap rows, self hidden by default,
          // seller names are self-reported external content and marked so.
          const lb = (typeof getMppLeaderboard === "function" ? getMppLeaderboard() : null) || { rows: [], stale: true };
          const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 50);
          const sort = args.sort === "usd" ? "usd" : "calls";
          const include = args.include === "all" ? "all" : "external";
          let board = Array.isArray(lb.rows) ? lb.rows.filter((r) => r.transfers > 0 || (r.d30?.transfers || 0) > 0) : [];
          if (include === "external") board = board.filter((r) => !r.self);
          board = board.slice().sort((a, b) => sort === "usd"
            ? ((b.d7?.volumeUsdc || 0) - (a.d7?.volumeUsdc || 0)) || (b.transfers - a.transfers)
            : ((b.d7?.transfers || 0) - (a.d7?.transfers || 0)) || (b.transfers - a.transfers)).slice(0, limit);
          // Each outside row is named by its recipient wallet; the sellers' own
          // names ride in sellerProvided (src/listing-text.js serveSellerRow).
          const rows = board.map((r, i) => {
            const sellers = (r.sellers || []).map(serveSellerRow);
            const named = r.self ? null : joinSellerNamesForServe(sellers);
            return {
            rank: i + 1,
            name: r.self ? "this host" : r.recipient || "unnamed recipient",
            ...(named ? named.marker : {}),
            network: "eip155:4217",
            wallet: r.recipient,
            homepage: null,
            transfersWindow: r.transfers,
            transfers7d: r.d7?.transfers || 0,
            transfers30d: r.d30?.transfers || 0,
            payersWindow: r.payers,
            volumeUsdc7d: Math.round((r.d7?.volumeUsdc || 0) * 10000) / 10000,
            routable: !!r.routable,
            ...(r.self ? {} : { untrustedContent: true }),
            ...(named?.sellerProvided ? { sellerProvided: named.sellerProvided } : {}),
            };
          });
          return sellerDataResult({
            wire: "mpp",
            measure: "inbound USDC.e transfers on Tempo (chain 4217) to the recipient each seller's live MPP challenge names - a window read plus rolling 7d/30d, a proxy for settlements, not lifetime",
            window: lb.window ? `~${lb.window.approxHours}h (${lb.window.blocks} blocks)` : null,
            asOf: lb.generatedAt ? new Date(lb.generatedAt).toISOString() : null,
            sort, include,
            totalSellers: Array.isArray(lb.rows) ? lb.rows.length : 0,
            results: rows,
            ...(rows.some((r) => r.untrustedContent) ? { containsUntrustedContent: true } : {}),
            ...(lb.stale ? { note: "Leaderboard is stale or still warming - the on-chain read runs twice a day." } : {}),
            source: `${baseUrl}/api/mpp-leaderboard`,
          });
        }
        if (name === "sellers.list" && sellersListed) {
          const snap = getLeaderboard() || {};
          const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 50);
          const sort = args.sort === "calls" ? "calls" : "usd";
          const include = args.include === "all" ? "all" : "external";
          // Self-wallet filter: agents asking "who else is on x402?" want the
          // host's own wallet hidden by default. The hosted catalog ranks
          // because of this very tool process, so leaving it in skews the top
          // toward Agent402 itself.
          const self = (process.env.WALLET_ADDRESS || "").toLowerCase();
          let board = Array.isArray(snap.leaderboard) ? snap.leaderboard : [];
          if (include === "external" && self) board = board.filter((r) => (r.wallet || "").toLowerCase() !== self);
          board = rankLeaderboard(board, sort).slice(0, limit);
          // Trim to a token-cheap row shape — full row (origins, endpoints,
          // etc.) is at /api/leaderboard for agents that want it. Round USDC
          // to 4dp to match the HTML page's display precision and keep the
          // JSON compact.
          // F09: a seller's name/homepage is self-reported, external content.
          // Mark every non-self row as untrusted data so a downstream selecting
          // agent never treats seller copy as an instruction. The name on our own
          // row (matching WALLET_ADDRESS) is read through the same screen.
          const rows = board.map((r) => {
            const isSelf = self && (r.wallet || "").toLowerCase() === self;
            // An outside row is named by its wallet; its own name, homepage and
            // origins ride in sellerProvided (serveSellerRow).
            // Our own row keeps its name.
            const s = serveSellerRow(isSelf ? { ...r, self: true } : r);
            return {
              rank: r.rank,
              name: s.name,
              ...sellerRowMarker(s),
              network: r.network,
              wallet: r.wallet,
              homepage: s.homepage ?? null,
              callsSettled: r.callsSettled || 0,
              totalUsd: Math.round((r.totalUsd || 0) * 10000) / 10000,
              uniqueBuyers: r.uniqueBuyers || 0,
              ...(isSelf ? {} : { untrustedContent: true }),
              ...(!isSelf && s.sellerProvided ? { sellerProvided: s.sellerProvided } : {}),
            };
          });
          const anyExternal = rows.some((r) => r.untrustedContent);
          return sellerDataResult({
            window: snap.windowLabel || "24h",
            asOf: snap.asOf,
            sort,
            include,
            totalSellers: (snap.leaderboard || []).length,
            results: rows,
            ...(anyExternal ? { containsUntrustedContent: true } : {}),
            ...(snap.warming || snap.scanSkipped ? { note: "Cache is warming - results may be partial. Retry in ~60s." } : {}),
            source: `${baseUrl}/api/leaderboard`,
          });
        }
        // Curated tools called by name: route to the same handler as
        // call_tool but use `name` as the slug and `args` as params directly.
        if (name === "payment.info") {
          return mcpJsonResult({
            // How a client with no wallet pays by card, first, while credits
            // are on sale (src/front-door-copy.js: the connector sign-in named
            // first while it is on); absent otherwise, and on an app already
            // signed in to credits.
            ...(!grant && cardPaySentence(baseUrl) ? { payByCard: cardPaySentence(baseUrl) } : {}),
            // The local install as a default payer (src/default-payer.js): it
            // pays other x402 sellers from the user's own wallet, never here.
            payOtherSellers: defaultPayerParagraph({ credits: creditsSalesEnabled() }),
            // Every tool's answer contract and its rule (src/paid-answer-contract.js; absent while its switch is off).
            ...((ac) => (ac ? { answerContracts: ac } : {}))(paidAnswerContractsSummary(catalog, { baseUrl })),
            connector: grant ? `signed in to credits: call a paid tool and it is paid from this account's balance, under a daily cap, with no wallet. A tool that takes minutes answers with a link to its result. Balance and caps: ${baseUrl}/credits/account` : "hosted free tier - no wallet is held on this connector (authless)",
            credits: { onSale: creditsSalesEnabled(), how: `${creditsSalesEnabled() ? `packs are sold by ${creditsPayPhrase()} at ${baseUrl}/credits` : "new credits are not on sale; a key already issued keeps working"}: Authorization: Bearer a402_<key> on any paid HTTP route except the wallet-identity-bound ones and the routes that buy from an outside seller (the router's execute tiers, seller-payability, decide-execute and the flight routes), which take a wallet payment, or AGENT402_CREDITS_KEY on the agent402-mcp npm server; the list price is held before the call and debited only on success`, balance: `${baseUrl}/api/credits/balance`,
              // What each pack on offer covers, counted from the catalog's list
              // prices (src/credits-coverage.js), so an agent can advise its owner.
              ...(creditsSalesEnabled() ? { packsCover: packCoverageLines(catalog), balancePage: `${baseUrl}/credits/account` } : {}),
              // Named only while credits are on sale and the connector sign-in is on.
              ...(creditsConnectorOn() ? { connector: `${baseUrl}${CREDITS_CONNECTOR_PATH}`, connectorHow: "add this address as the connector instead of /mcp: the app asks you to sign in with your email and pays for paid tool calls from your credits balance under a daily cap you set, with no key or wallet" } : {}) },
            // DERIVED, never typed. This block quoted the pre-2026-08-23 ladder
            // for three weeks - every figure understated 1.7x to 3.4x - and an
            // agent budgeting from a machine surface under-budgets, pays, and
            // is refused. llms.txt was right the whole time because it derives
            // its numbers; this does the same now.
            reports: { what: `finished, cited report products with a data appendix - ${reportLadder().agentLadder} - the same endpoints over x402/MPP or by card`, human: `${baseUrl}/reports`, humanPricing: `people pay ${reportLadder().cardLadder} by card; the card price includes payment processing, so an agent paying per call pays the lower tool price above for the same report`, ...(monitorSalesEnabled() ? { monitors: `${baseUrl}/monitors`, monitorPricing: reportLadder().monthlySentence } : {}) },
            freeTier: {
              pureCpuToolsFree: freeCount,
              how: [
                "pure-CPU tools run free here (rate-limited)",
                ...(payX402 ? ["paid tools are payable in the call on this connector over x402 (the first ask is an isError tool result whose first text block is the x402 PaymentRequired as JSON; send the signed payment in _meta[\"x402/payment\"] and the settle receipt returns in _meta[\"x402/payment-response\"] - an x402 MCP client handles it; a free tool at its rate limit offers the same, so a paying client is served past it)"] : []),
                ...(payMpp ? [`${payX402 ? "and" : "paid tools are payable on this connector"} over MPP (the first ask is a tool result whose challenges ride in _meta[\"org.paymentauth/payment-required\"]; on the tasks path the ask is JSON-RPC error -32042, and a presented credential that is refused is -32043; send the credential in _meta[\"org.paymentauth/credential\"], receipt returns in _meta[\"org.paymentauth/receipt\"] - mppx's McpClient.wrap() handles it)`] : []),
                ...(longCallNote && !grant ? [longCallNote] : []),
                payX402 || payMpp ? "or via the npm server with a credits key or a wallet" : "paid tools are not payable on this connector, so run the npm server with a credits key or a wallet, or call them over HTTP with either",
              ].join("; "),
              proofOfWork: "a walletless client can solve a proof-of-work puzzle instead of paying on eligible tools",
            },
            pay: {
              model: "HTTP 402 + x402, settled in USDC on-chain, non-custodial (you hold the key)",
              mpp: `paid endpoints also accept MPP (Machine Payments Protocol, the Payment HTTP auth scheme), except a route /api/pricing marks x402Schemes ["upto"] or paymentMethods ["credits"]: the same 402 carries a WWW-Authenticate: Payment challenge, an mppx client pays out of the box, settling USDC on Base/Celo or ${tempoCurrencyPhrase()} natively on Tempo - see ${baseUrl}/what-is-mpp${mppOfferGateClauseIfOffered({ code: (x) => x }) ? `; ${mppOfferGateClauseIfOffered({ code: (x) => x })}` : ""}`,
              rails: RAILS_PAREN,
              // A network the 16-accept cap leaves out of some routes' 402
              // (src/public-networks.js); absent while every 402 carries all.
              ...(capDroppedSentence() ? { capDropped: capDroppedSentence() } : {}),
              baseGas: BASE_NO_GAS_SENTENCE,
              start: `${baseUrl}/start`,
              setup: `run the agent402-mcp npm server: \`npx agent402-mcp\` with ${npmEvmSetup} and/or SOLANA_AGENT_KEY=<base58 secret> for Solana. ${NPM_WALLET_WARNING} ${noSignupSentence("No signup, no API key.")}`,
              // DERIVED. Both ranges here were hand-typed and kept through two
              // repricings: the pack ceiling was over ten times the real one and
              // the report range stopped a tier short of the priciest product.
              // An agent budgets from this surface, so an under-quote is a 402 it
              // was told not to expect - the same defect this tool's `reports`
              // line was fixed for, one field away. test-price-prose pins the
              // retired figures by name, so do not quote them back in here.
              prices: `most tools ${TYPICAL_PRICE_RANGE.text} per call${gatewayRange ? `, LLM gateway tiers ${gatewayRange}` : ""} (the metered tier is quoted per request${networkFloorUsd(ROBINHOOD_CAIP2) > 0 ? `; on Robinhood Chain (USDG) every call costs at least $${networkFloorUsd(ROBINHOOD_CAIP2)}` : ""}${premiumClause() ? `; ${premiumClause()}, listed under payment.premiumUsdByNetwork on ${baseUrl}/api/pricing` : ""}), multi-tool skill packs ${PACK_PRICE_RANGE.text}, model-backed report products ${agentReportPriceRange()?.text || "priced per product"} - see each tool's exact price in catalog.search results`,
              llmGateway: `the /v1 OpenAI-compatible endpoints settle the same way. Default: point any OpenAI SDK at ${baseUrl}/v1/metered through an x402-paying fetch, calling POST /v1/metered/chat/completions or the /v1/metered/messages and /v1/metered/responses wires. ${meteredQuoteSentence().replace(/`/g, "")} The flat tiers${gatewayFlat ? ` (${gatewayFlat})` : ""} stay as the predictable-price option at ${baseUrl}/v1. ${keyOrWalletPhrase().replace(/^./, (c) => c.toUpperCase())}`,
              retries: `on this connector put a key of its own in a paid call's _meta["org.agent402/idempotency-key"]; over HTTP send an Idempotency-Key header (or the x402 payment-identifier extension). Either replays a served paid call within 10 minutes instead of charging again, ${KEYED_REPLAY_WHO} (${KEYED_REPLAY_ELSE}); a request re-sent with the same signed EVM payment is answered from its first answer too when the first was sent with no key (X-Replayed-Answer: 1), except a file, which is kept only for a call that carried a key, and on identity-bound routes, routes with a lasting effect and streamed calls`,
              // The Circle Gateway batched option, read from the live offer
              // (src/gateway-nanopayments.js); absent while it is off.
              // The AWS Marketplace listing, only while its public address is named (src/aws-presence.js).
              ...((aws) => (aws ? { aws: { what: "Agent402 tools sold in AWS Marketplace: an agent on Amazon Bedrock AgentCore pays per call in US dollars through AgentCore Payments with the AWS Billing connector, billed on the AWS invoice", guide: `${baseUrl}${aws.guidePath}`, listing: aws.listingUrl } } : {}))(awsPresence()),
              ...(gatewayOfferPublic() ? { batched: `on ${gatewayOfferNetworkNames().join(" and ")} the 402 also carries a Circle Gateway batched accept (extra.name ${gatewayOfferPublic().kind}) at the same price: after a USDC deposit into Circle Gateway, each payment is a signature against that balance with no gas per call, settled off chain in batches. agent402-mcp and agent402-client pay the plain accept; a client that signs under the Gateway domain can choose the batched one` } : {}),
            },
            ...(mppStartHere.length ? { mppStartHere: { what: `fast, low-priced routes that ${mppFlagshipOffersPhrase()}: a good first call for a new MPP client (call by slug with catalog.call, or pay the HTTP route with mppx)`, routes: mppStartHere, more: `${baseUrl}/what-is-mpp#start-here` } } : {}),
            // An empty wallet's way forward, as fields (src/next-step.js); a
            // refused payment's 402 carries the same block with the call's amount.
            emptyWallet: emptyWalletGuide(baseUrl),
            spendControls: { perCall: "AGENT402_MAX_PER_CALL caps any single call ($5 by default; 0 or off disables)", totalBudget: "AGENT402_BUDGET caps cumulative spend for the session (opt-in; unset means no session cap)", enforced: "on the payment that is signed" },
            balanceAndHistory: {
              balance: "check a wallet's USDC balance via catalog.call with slug wallet-balances (multi-chain) or wallet-balance (single)",
              transactions: "pull a wallet's transaction history via catalog.call with slug wallet-transactions",
              note: "these are on-chain read tools, paid per call: from a credits key or a wallet, on the npm server or over HTTP",
            },
          });
        }
        // First-class tools are exposed under their MCP name (mcpNameOf), but
        // the router accepts every historical spelling — exposed name, legacy
        // snake form, raw kebab slug — so no existing caller breaks across
        // renames. Flagships may be free or wallet-only; wallet-only falls
        // through to the paid-access response below (same as call_tool).
        const { isNamed, resolvedSlug, entry } = callTargetOf(name, args);
        // After resolveListedName, catalog.call is the envelope path; everything
        // else must be a named flagship (or legacy alias mapped above).
        // A stock tool this server does not list (no stock data provider):
        // the same not-offered answer its HTTP route gives, never "unknown".
        const unlistedStock = !isNamed && name !== "catalog.call"
          ? [...STOCK_SLUGS].find((slug) => FLAGSHIP_MCP_NAMES[slug] === name && !tools.has(slug))
          : (!entry && STOCK_SLUGS.has(resolvedSlug) ? resolvedSlug : null);
        if (unlistedStock) {
          return { content: [{ type: "text", text: `${stockNotOffered({ slug: unlistedStock, baseUrl }).message} (${unlistedStock})` }], isError: true };
        }
        // Same for a Kalshi tool while KALSHI_TOOLS is off (src/kalshi-switch.js).
        const unlistedKalshi = name === "catalog.call" && !entry && (KALSHI_SLUGS.has(resolvedSlug) || CONTRACTOR_REPORT_SLUGS.has(resolvedSlug) || COIN_ALERT_SLUGS.has(resolvedSlug) || FORM_INBOX_SLUGS.has(resolvedSlug)) ? resolvedSlug : null;
        if (unlistedKalshi) {
          return { content: [{ type: "text", text: `${kalshiNotOffered().message} (${unlistedKalshi})` }], isError: true };
        }
        if (name !== "catalog.call" && !isNamed) {
          return { content: [{ type: "text", text: `Unknown tool ${quotedEcho(rawName)}.${nearestSentence(name)} Run a tool by its slug with catalog.call.` }], isError: true };
        }
        if (!entry) {
          // A slug we RETIRED is named as retired, with its replacement, and
          // counted like the HTTP 410 (tool_gone, surface mcp), so an old
          // catalog copy walked over the connector is visible too.
          const gone = retiredEntryForSlug(resolvedSlug);
          if (gone) {
            const rep = gone.replacement ? tools.get(gone.replacement) : null;
            try { capturePostHogToolGone({ route: gone.route, replacement: rep ? rep.def.route : "GET /api/find", source: toolGoneSourceOf({ headers: reqHeaders, surface: "mcp" }) }); } catch { /* telemetry never breaks a response */ }
            const what = gone.kind === "pack" ? "Skill pack" : "Tool";
            return { content: [{ type: "text", text: `${what} ${gone.slug} was retired on ${gone.retiredAt}. ${rep ? `Use slug ${rep.def.slug} instead (${rep.def.route}).` : "There is no direct replacement; use catalog.search to find the closest live tool."}${!rep && gone.note ? ` ${gone.note}` : ""}` }], isError: true };
          }
          return { content: [{ type: "text", text: `Unknown slug ${quotedEcho(resolvedSlug)}.${nearestSentence(resolvedSlug)} Use catalog.search to find the right slug.` }], isError: true };
        }
        // The x402 MCP wire: a call carrying _meta["x402/payment"] (and no MPP
        // credential: when both ride along, MPP is used, as before this wire)
        // is paid over x402 on any tool, a free one included, and never meets
        // the free-tier limiter: a buyer who pays is never refused for rate.
        const x402Read = x402Loopback && !credentialHeaderFromMeta(req.params?._meta) ? readPaymentFromMeta(req.params?._meta) : null;
        if (x402Read && (!x402Read.ok || x402Read.payment)) {
          return withIdempotencyHeaderNotice(req.params, await payOverX402(entry, req.params, args, isNamed, ip, signal, x402Read, tookPayment));
        }
        if (!entry.free && grant && !credentialHeaderFromMeta(req.params?._meta)) {
          // Signed in through the connector sign-in: paid from the grant's
          // credits balance, under its daily cap, by the credits gate.
          return withIdempotencyHeaderNotice(req.params, await payOverCredits(entry, req.params, args, isNamed, ip, signal, grant, ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META], tookPayment));
        }
        if (!entry.free) {
          // Native MPP (2026-08-19): with the MPP gates mounted, a paid tool is
          // payable right here on the connector. The call is replayed as a
          // loopback HTTP request to our own paid route so the REAL gates
          // verify + settle (settlement authority unchanged); we only
          // translate wire shapes (see src/mcp-mpp.js). Without the gates
          // (no MPP_SECRET_KEY) the old paid-access instructions stand.
          if (!mppLoopback) {
            // No MPP gates: the x402 offer alone, when this boot has a paywall.
            // A long call gets the text alone (its HTTP route, as a job).
            const offer = isLongCall(entry.def) ? null : await x402Offer(x402TargetOf(entry.def, isNamed), paidParamsOf(args, isNamed), ip, signal);
            return withIdempotencyHeaderNotice(req.params, (offer && buildPaymentRequiredResult(offer, { lead: walletRequiredLead(entry.def), message: walletRequiredText(entry.def, { x402: true }), outputSchema: listedOutputSchemaOf(entry.def, isNamed) }))
              || { content: [{ type: "text", text: walletRequiredText(entry.def) }], isError: true });
          }
          return withIdempotencyHeaderNotice(req.params, await payOverMpp(entry, req.params, args, isNamed, ip, signal, ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META], tookPayment));
        }
        // A free (proof-of-work) tool is served from a message over the
        // global 100 KB parser's limit only when it declares largeInput (it
        // reads an inline image under its own caps): a free tool's work is
        // otherwise bounded by what a 100 KB message carries.
        if (largeBody && !entry.def.largeInput) {
          return { content: [{ type: "text", text: `This message is larger than ${MCP_FREE_BODY_MAX_KB} KB, and ${entry.def.slug} takes an input of up to ${MCP_FREE_BODY_MAX_KB} KB. Send it in parts of ${MCP_FREE_BODY_MAX_KB} KB or less. Nothing was run or charged.` }], isError: true };
        }
        const toolBudget = mcpLimiter.check(limitKey);
        if (toolBudget.limited) {
          const limitText = [`Free-tier rate limit reached (${perAccount ? RATE_LIMIT_ACCOUNT_WORDS : RATE_LIMIT_WORDS}); it resets in ${waitInWords(toolBudget.retryAfterSeconds)}.`, connectorNextStep(baseUrl, { limited: true })].filter(Boolean).join(" ");
          // A free tool at its limit offers its own x402 challenge (the HTTP
          // route's), so a client that can pay is served now: it pays in
          // _meta["x402/payment"] and the call skips this limiter.
          const offer = isLongCall(entry.def) ? null : await x402Offer(entry.def, paidParamsOf(args, isNamed), ip, signal, { reuse: true });
          return (offer && buildPaymentRequiredResult(offer, { lead: limitText, message: `${limitText} To be served now, pay this call over x402: sign one of the accepts in this result's PaymentRequired and call again with the payment in _meta["x402/payment"] (an x402 MCP client does this automatically). Or pay per call from the npm server: npx agent402-mcp with AGENT_KEY. ${baseUrl}/llms.txt`, outputSchema: listedOutputSchemaOf(entry.def, isNamed) }))
            // A FREE_MODE server takes no payment: the limit's own words stand alone.
            || { content: [{ type: "text", text: freeModeServer() ? limitText : `${limitText} For unmetered access pay per call via x402: npx agent402-mcp with AGENT_KEY. ${baseUrl}/llms.txt` }], isError: true };
        }
        // Flagship tools called by name: args IS the params (no envelope).
        // call_tool path: accept params as object, JSON string, or flattened.
        let params;
        if (isNamed) {
          params = args;
        } else {
          // Accept params as an object OR a JSON string — LLM clients (e.g.
          // some Claude Code calls) often stringify object arguments.
          //
          // ALSO: many LLMs ignore the {slug, params} envelope and flatten —
          // e.g. { slug: "whois", domain: "example.com" } instead of
          // { slug: "whois", params: { domain: "example.com" } }. When
          // `params` is missing/invalid, treat the rest of `args` as params.
          params = args.params;
          if (typeof params === "string") {
            const s = params.trim();
            try { params = JSON.parse(s); }
            catch {
              const eq = s.indexOf("=");
              params = eq > 0 ? { [s.slice(0, eq).trim()]: s.slice(eq + 1).trim() } : {};
            }
          }
          if (!params || typeof params !== "object" || Array.isArray(params)) {
            const { slug: _drop, ...rest } = args;
            params = rest && typeof rest === "object" && Object.keys(rest).length ? rest : {};
          }
        }
        // Same contract as the express kit routes; handlers only see input.
        // Time the call so the analytics dispatcher gets accurate latency for
        // MCP traffic (same as the HTTP path). Errors here flow into the
        // catch below and are reported with errored:true.
        const startedAt = Date.now();
        let result;
        try {
          // F14: don't start work for a request already aborted (deadline/
          // disconnect), and hand the signal to the handler so a signal-aware
          // one (or a fetch inside it) can bail early. CPU-bound handlers still
          // run to completion, but the transport is closed and the slot is only
          // released after this promise settles (see the POST /mcp handler).
          if (signal?.aborted) throw Object.assign(new Error("request aborted"), { statusCode: 499 });
          const tooDeep = inputDepthRefusal(params);
          if (tooDeep) throw Object.assign(new Error(tooDeep), { statusCode: 400 });
          // A URL past the cap is the caller's 400, as on the route (src/url-input-cap.js).
          const overlong = overlongUrlRefusal(params);
          if (overlong) throw Object.assign(new Error(overlong), { statusCode: 400 });
          const callReq = { headers: {}, query: params, body: params, ip, signal };
          result = await runAsCallerOf(callReq, () => runAsRouteCall(() => entry.def.handler(params, callReq)));
          // The blocking-domains record (src/blocking-domains.js): a call served
          // here never reaches the HTTP route, so its answer is read here, under
          // the connector's own caller (limitKey), never one loopback caller.
          if (!ownTraffic) noteConnectorAnswer({ slug: entry.def.slug, input: params, status: 200, body: result, limitKey });
        } catch (handlerErr) {
          if (!ownTraffic) {
            const st = Number(handlerErr?.statusCode) || 500;
            noteConnectorAnswer({ slug: entry.def.slug, input: params, status: st, body: toolErrorFields(handlerErr), limitKey });
          }
          // statusCode lets the analytics dispatcher split 4xx (bad input) from
          // 5xx (handler/upstream broke). errorMessage flows into the diagnostic
          // log so we can spot patterns like a single bad caller hammering one
          // tool with the wrong field shape.
          onServed(entry.def.slug, {
            latencyMs: Date.now() - startedAt,
            errored: true,
            statusCode: handlerErr.statusCode || 500,
            errorMessage: handlerErr.message,
            inputKeys: params && typeof params === "object" ? Object.keys(params) : [],
          });
          // Self-correction envelope: when the call fails the LLM caller almost
          // always has enough information in the original tool description, but
          // it ignored it. Echo the expected shape + a working example back so
          // the next attempt can fix itself without another search_tools call.
          //
          // ...EXCEPT WHEN THE FAILURE WAS NOT THE INPUT. Every error took this
          // branch, including an upstream that refused or throttled US, and to
          // an agent "here is the expected shape, call again" reads as one
          // instruction: reshape the input and retry. It would retry into a host
          // that is rate-limiting us, and conclude its own input was wrong about
          // a subject it got right. Same envelope, same defect, one surface over
          // from the HTTP route binder - which is the reason to fix the class
          // here rather than the instance there.
          // Whose fault is read from the error's own attribution and kind
          // (src/upstream-deadline.js, src/tool-error-fields.js): a third
          // party is named only when a definite answer from it set
          // "upstream"; our own 500 says it is ours, our own limit names the
          // limit, and a URL the caller supplied gets "check the URL, or retry".
          const upstreamStatus = Number.isInteger(handlerErr?.upstreamStatus) ? handlerErr.upstreamStatus : null;
          const attribution = attributionOf(handlerErr);
          const status = handlerErr.statusCode || 500;
          const hint = {
            error: mcpAnswerText(handlerErr),
            tool: entry.def.slug,
            ...(upstreamStatus ? { upstreamStatus } : {}),
            ...(attribution ? { attribution } : {}),
            ...(typeof handlerErr?.hint === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(handlerErr.hint) ? { hint: handlerErr.hint } : {}),
            ...(Number.isInteger(handlerErr?.retryAfter) ? { retryAfterSeconds: handlerErr.retryAfter } : {}),
            ...(notCallersInput(handlerErr, status)
              // The free tier: no credential rides along here, so there is
              // nothing a push exception could apply to.
              ? faultAdvice(handlerErr, status)
              : {
                expected: entry.def.discovery?.inputSchema?.properties || {},
                required: entry.def.discovery?.inputSchema?.required || [],
                example: entry.def.discovery?.input || {},
                callWith: {
                  name: META_MCP_NAMES.call_tool,
                  arguments: { slug: entry.def.slug, params: entry.def.discovery?.input || {} },
                },
              }),
          };
          return { content: [{ type: "text", text: JSON.stringify(hint, null, 2) }], isError: true };
        }
        onServed(entry.def.slug, { latencyMs: Date.now() - startedAt, errored: false });
        if (result && result.__binary) {
          return mcpBinaryResult({ slug: entry.def.slug, bytes: result.__binary, contentType: result.contentType, headers: result.headers });
        }
        // A tool answer that carries seller envelopes states their note once (src/listing-text.js).
        result = withSellerProvidedNote(result);
        // Named flagships: structuredContent is the native tool result (matches
        // FLAGSHIP_OUTPUT_SCHEMAS). call_tool: envelope {slug, result} so the
        // meta outputSchema has stable named fields while content text stays
        // the raw tool JSON agents already parse.
        // A free answer past the connector's ceiling is cut and says so in
        // fields (src/mcp-answer-bound.js).
        // The text block is built once: when it fits the ceiling the compact
        // form fits too (it is the same JSON less whitespace), so it is sent
        // as built and the answer is not serialized again to be measured.
        // When it does not fit, the compact form is sent instead.
        const maxBytes = mcpMaxAnswerBytes();
        let pretty;
        try { pretty = JSON.stringify(result, null, 2); } catch { pretty = undefined; }
        if (typeof pretty === "string" && (pretty.length * 3 <= maxBytes || Buffer.byteLength(pretty) <= maxBytes)) {
          if (isNamed) return mcpJsonResult(result, pretty);
          return { content: [{ type: "text", text: pretty }], structuredContent: { slug: entry.def.slug, result } };
        }
        const { value, bound } = boundAnswer(result, maxBytes);
        if (bound) result = withAnswerBound(value, bound);
        // Past this point the indented form is over the ceiling, so the text
        // block is compact whether or not the answer was cut: a cut answer as
        // it was sized, an uncut one as the form the bound measured to fit.
        const compact = JSON.stringify(result);
        if (isNamed) return mcpJsonResult(result, compact);
        return {
          content: [{ type: "text", text: compact }],
          structuredContent: { slug: entry.def.slug, result, ...(bound ? { answerBound: bound } : {}) },
        };
      } catch (err) {
        // A payment ask is a JSON-RPC ERROR (-32042) by mppx's wire, not an
        // isError text the client would show verbatim - let the SDK send it.
        if (err instanceof McpError) throw err;
        return { content: [{ type: "text", text: `Agent402: ${mcpAnswerText(err)}` }], isError: true };
      }
    }));

    return server;
  }

  // Wildcard CORS so browser-based MCP clients (inspector, web agents) work;
  // claude.ai connects server-side and ignores this. This is a deliberate
  // product requirement for a PUBLIC MCP connector (security audit A402-12).
  // It is safe because it is CREDENTIAL-FREE: Access-Control-Allow-Credentials
  // is never set, so browsers won't attach cookies, and the wildcard origin +
  // credentials combination is rejected by the browser anyway. There is no
  // cookie/session authority on /mcp; abuse is bounded by the per-IP/per-minute
  // and per-hour rate limits (AGENT402_MCP_MAX_PER_MIN / _PER_HOUR), not by
  /**
   * tasks/get, tasks/update and tasks/cancel, in the ext-tasks wire shape.
   * Returns a complete JSON-RPC response object (never throws).
   *
   * Access control: a task started without a sign-in has no authorization
   * context to bind it to. The spec's instruction for exactly that case is a
   * high-entropy task id treated as the bearer (24 random bytes here) plus a
   * short TTL - the same model as /r/:sessionId. The 2026-07-28 extension has
   * no tasks/list, so there is no enumeration surface to withhold.
   * A long call paid from credits is started under a connector grant, and its
   * id is also the result link the person may share: tasks/get reads it by id
   * (what the link's page shows), and tasks/cancel is honored only from a
   * grant on the key that started it (`mayCancel`, src/credits-jobs.js).
   */
  // tasks/get carries the job's progress (src/job-progress.js) in
  // _meta["org.agent402/progress"]: status queued|running|succeeded|failed,
  // stage, progress 0-1, etaSeconds; a live task's poll interval follows it.
  let profileBySlug = null;
  function withTaskProgress(out, rec) {
    try {
      profileBySlug ??= new Map(Object.values(catalog).filter((d) => d?.asyncProfile).map((d) => [d.slug, d.asyncProfile]));
      const profile = profileBySlug.get(rec.slug) || null;
      const pollSeconds = Math.max(1, Math.round((rec.pollIntervalMs || 5000) / 1000));
      const { retryAfterSeconds, ...view } = progressView(rec, { pollSeconds, basisSeconds: profile?.basisSeconds ?? null, expectedSeconds: profile?.expectedSeconds ?? null, maxSeconds: profile?.maxSeconds ?? null });
      if (rec.status === "working" && retryAfterSeconds) out.pollIntervalMs = retryAfterSeconds * 1000;
      out._meta = { ...(out._meta || {}), [TASK_PROGRESS_META]: view };
    } catch { /* progress is advisory */ }
    return out;
  }

  // tasks/get of a large result reads under the process's read budget
  // (src/job-read-budget.js): spent, the read answers busy (503 with
  // Retry-After at the HTTP layer) and the result stays where it is.
  const TASK_READ_BUSY_MESSAGE = `Many large results are being read right now. Retry after ${JOB_READ_BUSY_RETRY_SECONDS} seconds; the result is kept until the task expires.`;
  async function handleTaskRpc(body, req = null, hold = null) {
    const id = body?.id ?? null;
    const err = (code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
    const okResult = (result) => ({ jsonrpc: "2.0", id, result });

    // A client that did not declare the extension on THIS request has no
    // business driving tasks (spec: servers MUST return -32021).
    if (!clientDeclaresTasks(body?.params)) {
      return err(TASK_MISSING_CAPABILITY, "Missing required client capability", {
        requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
      });
    }
    const taskId = body?.params?.taskId;
    if (typeof taskId !== "string" || !taskId) return err(TASK_INVALID_PARAMS, "Failed to retrieve task: taskId is required and must be a string");

    // tasks/cancel and tasks/update need the task's state, never its answer:
    // they read it without the result when the stores can (getMeta). Every
    // other read of a record, tasks/get above all, is held from the read
    // budget before it reads and shares one load (src/job-read-budget.js).
    const metaOnly = body.method !== "tasks/get" && typeof tasks.getMeta === "function" && (!creditsJobs || typeof creditsJobs.metaOf === "function");
    const reading = !metaOnly && hold;
    const busy = () => { hold.busy = true; return err(-32000, TASK_READ_BUSY_MESSAGE); };
    // Held before the record is read: its size when a store knows it or reads
    // it without the result, else a provisional hold of the largest record.
    const sizeOf = async () => {
      const sizes = [await storeSizeOf(tasks, taskId), creditsJobs ? await storeSizeOf(creditsJobs, taskId) : 0];
      return sizes.includes(null) ? null : maxOf(sizes);
    };
    let rec;
    let credits = false;
    try {
      const loader = async (stateOnly) => {
        const own = await (stateOnly ? tasks.getMeta(taskId) : tasks.get(taskId));
        // A long call paid from credits is a job (src/credits-jobs.js) and a task by the same id.
        if (!own && creditsJobs) return { rec: await (stateOnly ? creditsJobs.metaOf(taskId) : creditsJobs.taskOf(taskId, creditsJobResult)), credits: true };
        return { rec: own, credits: false };
      };
      let read = null;
      if (reading) {
        const states = typeof tasks.getMeta === "function" && (!creditsJobs || typeof creditsJobs.metaOf === "function");
        // Every counted read of this task shares one hold and one read.
        const held = await hold.read({ sizeOf, provisionalBytes: provisionalBytesOf(tasks, creditsJobs), load: () => loader(false), loadState: states ? () => loader(true) : null, recOf: (v) => v.rec });
        if (held.busy) return busy();
        read = held.value;
      } else read = await loader(metaOnly);
      ({ rec, credits } = read);
    } catch (e) { return e?.loadTimedOut && reading ? busy() : err(TASK_INTERNAL_ERROR, "Internal error reading task state"); }
    if (rec === "expired") return err(TASK_INVALID_PARAMS, "Failed to retrieve task: Task has expired");
    if (!rec) return err(TASK_INVALID_PARAMS, "Failed to retrieve task: Task not found");
    if (reading && !hold.fit(rec.status === "completed" ? resultBytesOf(rec) : 0, rec.status === "completed" ? { rec, credits } : undefined)) return busy();

    if (body.method === "tasks/get") {
      // A finished answer handed over: the store may let it go first when full.
      if (rec.status === "completed" && !credits) { try { tasks.noteRead?.(taskId); } catch { /* advisory */ } }
      return okResult(withTaskProgress(detailedTask(rec), rec));
    }
    if (body.method === "tasks/cancel") {
      // A credits run is canceled only by the balance that started it: its
      // link (the same id) is shared to show the result, never to end the run.
      // Read from the record too, whichever store answered.
      if ((credits || rec?.paidFrom === "credits") && !mayCancel(rec, creditsLoopback ? req?.mcpCreditsGrant || null : null)) {
        return err(TASK_INVALID_PARAMS, "Failed to cancel task: only the account that started this run can cancel it");
      }
      // Cooperative and eventually consistent: we abort the live run, which
      // makes the paid request a non-200 and CANCELS settlement.
      try { await (credits ? creditsJobs : tasks).cancel(taskId); } catch { return err(TASK_INTERNAL_ERROR, "Internal error canceling task"); }
      return okResult(taskAck());
    }
    // tasks/update: this connector never elicits, so it never surfaces
    // inputRequests and a task never reaches input_required. Every
    // inputResponses key is therefore for an unknown request, which the spec
    // says to ignore. Acknowledge so a client is not left retrying.
    return okResult(taskAck());
  }

  // origin. DO NOT add Access-Control-Allow-Credentials here.
  app.use(path, (req, res, next) => {
    setMcpCors(res);
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  // 2026-07-28 serving (SDK v2 createMcpHandler, modern-only: 2025-era traffic
  // never reaches it, see app.post below). One handler per mount, built on the
  // first modern request; the factory builds a fresh server per request from
  // the context app.post sets, so the two eras share buildServer and cannot
  // drift apart.
  const mcpRequestContext = new AsyncLocalStorage();
  let _modernHandler = null;
  const modernHandler = () => (_modernHandler ||= createMcpHandler(() => {
    const c = mcpRequestContext.getStore();
    return buildServer(c.ip, c.signal, c.heartbeatToken, c.serverOpts);
  }, { legacy: "reject", onerror: (err) => console.warn(`[mcp] 2026-07-28 request refused or failed: ${logSafe(mcpErrorText(err, 160), 160)}`) }));
  // The same SDK ladder for the 2026-07-28 methods answered ahead of it
  // (tasks/*, skills/*): the envelope, the revision, MCP-Protocol-Version,
  // Mcp-Method and Mcp-Name are checked exactly as on every other modern
  // request. This handler's factory is reached only once every rung passed;
  // it marks the pass and ends the exchange, so a refusal is the SDK's own.
  const LADDER_PASSED = "mcp-ladder-passed";
  const ladderContext = new AsyncLocalStorage();
  let _ladderHandler = null;
  const ladderHandler = () => (_ladderHandler ||= createMcpHandler(() => {
    ladderContext.getStore().passed = true;
    throw Object.assign(new Error(LADDER_PASSED), { [LADDER_PASSED]: true });
  }, { legacy: "reject", onerror: (err) => { if (!err?.[LADDER_PASSED]) console.warn(`[mcp] 2026-07-28 request refused or failed: ${logSafe(mcpErrorText(err, 160), 160)}`); } }));
  /** null when a 2026-07-28 request passes the SDK's validation ladder, else
   *  the SDK's refusal (a web Response). */
  async function modernLadderRefusal(req, signal) {
    const probe = { passed: false };
    const webReq = await toWebRequest(req, req.body, { signal });
    const response = await ladderContext.run(probe, () => ladderHandler().fetch(webReq, { parsedBody: req.body }));
    if (!probe.passed) return response;
    try { await response.body?.cancel(); } catch { /* nothing to drain */ }
    return null;
  }

  // Stateless mode: a fresh server+transport per POST, no session table. Every
  // JSON-RPC message (including initialize) is self-contained, which survives
  // redeploys and needs no sticky routing.
  app.post(path, async (req, res, next) => {
    // The directory connector answers a signed-in app only: with no grant
    // (the sign-in off or not reached) it is the ordinary 404.
    if (directory && !(creditsLoopback && req.mcpCreditsGrant)) return next();
    // req.ip is derived via the app's "trust proxy" setting (TRUST_PROXY_HOPS:
    // the edge-appended XFF hop behind a proxy, the socket address with none
    // trusted), NOT a spoofable client-supplied X-Forwarded-For value. This is the only abuse control on the free tier,
    // so it must not be bypassable by injecting a header.
    const ip = (req.ip || req.socket.remoteAddress || "?").trim();
    // R-11 outer gate #1: per-IP raw-request cap, BEFORE allocating anything.
    // A JSON-RPC batch (an array body) is counted one hit per message, so a
    // batch cannot carry more messages past the cap than single requests
    // could. The count stops at the first refusal.
    // A message that goes to a paywall with a way to pay (payingCallOf) is
    // left off this count: a call that pays meets no request limit here, as
    // on its HTTP route. It is admitted while its caller's refused payments
    // are under their own bound, and counted there when its request ends
    // unless a paywall took its payment (below), so a junk, unfunded or used
    // payment buys nothing: each one is counted, and past the bound refused.
    const grantOfReq = creditsLoopback ? req.mcpCreditsGrant || null : null;
    const batch = Array.isArray(req.body) ? req.body : [req.body];
    const messages = Math.max(1, batch.length);
    const paying = batch.reduce((n, m) => n + (payingCallOf(m, grantOfReq) ? 1 : 0), 0);
    // A request signed in through the connector sign-in is counted on its
    // account; every other request on its address (connectorLimitKey).
    const limitKey = connectorLimitKey(ip, grantOfReq);
    let reqBudget = { limited: false };
    for (let i = 0; i < messages - paying && !reqBudget.limited; i++) reqBudget = mcpReqLimiter.check(limitKey);
    const refusedPay = !reqBudget.limited && paying > 0 ? mcpRefusedPayLimiter.peek(limitKey) : null;
    if (reqBudget.limited || refusedPay?.limited) {
      const over = reqBudget.limited ? reqBudget : refusedPay;
      // A client that is told when to come back waits; one that is not retries at once.
      res.setHeader("Retry-After", String(over.retryAfterSeconds));
      return res.status(429).json({ jsonrpc: "2.0", error: { code: -32000, message: (reqBudget.limited ? reqLimitText : refusedPayLimitText)(path, over.retryAfterSeconds, isAccountLimitKey(limitKey)) }, id: req.body?.id ?? null });
    }
    // The paying calls of this request not yet known to have paid. Each one a
    // paywall takes is taken off (the CallTool handler's `tookPayment`); what is
    // left once the request is over is counted as refused payments: a payment
    // a paywall refused, a call refused before any paywall was asked, a
    // request no handler ran for. Counted when the handler has ended (the
    // `finally` below), so a caller that leaves early changes nothing; a
    // request answered before the handler is built is counted as it closes.
    const unprovenKey = limiterKey(limitKey);
    const unproven = (by) => { const n = (unprovenByKey.get(unprovenKey) || 0) + by; if (n > 0) unprovenByKey.set(unprovenKey, n); else unprovenByKey.delete(unprovenKey); };
    if (paying > 0 && (mcpPayingInFlight >= MCP_PAYING_MAX_CONCURRENT || (unprovenByKey.get(unprovenKey) || 0) + paying > refusedPay.remaining)) {
      res.setHeader("Retry-After", String(PAYING_BUSY_RETRY_SECONDS));
      return res.status(503).json({ jsonrpc: "2.0", error: { code: -32000, message: `Many calls that carry a payment are in progress ${isAccountLimitKey(limitKey) ? "for this signed-in account" : "from this address"} right now. Nothing was refused or charged; send this one again shortly.` }, id: req.body?.id ?? null });
    }
    const payingCalls = paying > 0 ? { left: paying, built: false, taken() { if (this.left > 0) { this.left--; unproven(-1); } } } : null;
    const countRefusedPayments = () => { if (payingCalls) for (; payingCalls.left > 0; payingCalls.left--) { unproven(-1); mcpRefusedPayLimiter.check(limitKey); } };
    let payingDone = false;
    const endPaying = () => { if (!payingCalls || payingDone) return; payingDone = true; mcpPayingInFlight--; countRefusedPayments(); };
    if (payingCalls) {
      mcpPayingInFlight++;
      unproven(paying);
      responseOn(res, "close", () => { if (!payingCalls.built) endPaying(); });
    }
    // A JSON-RPC batch on a revision that removed batching (2025-06-18 and
    // later) is refused whole, before any of its messages is read or run;
    // a 2025-03-26 or earlier batch is served as before. Counted above, so a
    // refused batch spends the caller's budget like any other request.
    const batchRefused = batchProtocolRefusal(req);
    if (batchRefused) return res.status(400).json(batchRefused);
    // A tool that mints on this server's own key (src/own-origin-only.js) is
    // called by no page on another site: refused before any payment is read.
    if (browserCrossSite(req, OWN_ORIGIN)) {
      for (const m of Array.isArray(req.body) ? req.body : [req.body]) {
        if (m?.method !== "tools/call") continue;
        const p = m.params && typeof m.params === "object" ? m.params : {};
        const args = p.arguments && typeof p.arguments === "object" ? p.arguments : {};
        if (callTargetOf(resolveListedName(p.name), args).entry?.def?.ownOriginOnly === true) {
          return res.status(403).json({ jsonrpc: "2.0", error: { code: -32000, message: OWN_ORIGIN_ONLY_ERROR }, id: m?.id ?? null });
        }
      }
    }
    // MCP Tasks (io.modelcontextprotocol/tasks). Answered here, ahead of the SDK
    // transport, for two reasons: polling must not consume a transport slot (it
    // is cheap and frequent), and the installed SDK implements the older
    // 2025-11-25 CORE tasks wire (tasks/result + tasks/list, nested `task`,
    // ttl/pollInterval), which is not the shape this extension puts on the wire.
    // It stays behind the per-IP request limiter above - the spec asks for rate
    // limiting on task operations to bound polling and id enumeration.
    // The protocol era of this request (see the imports): the SDK's own
    // classification, from the parsed body and the standard headers.
    // A request it cannot classify is served as 2025-era traffic.
    const modern = !legacyEnvelopeClaim(req) && !(await isLegacyRequest(eraProbeOf(req), req.body ?? undefined).catch(() => true));
    // Only a request that claims 2026-07-28 (the envelope, or a modern
    // MCP-Protocol-Version header) meets the ladder here; a malformed 2025-era
    // body keeps the answers below.
    const claimsModern = () => {
      const meta = req.body?.params?._meta;
      const header = req.headers["mcp-protocol-version"];
      return (meta && typeof meta === "object" && !Array.isArray(meta) && Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY)) || (typeof header === "string" && header.trim() >= MODERN_PROTOCOL_VERSION);
    };
    if (modern && ((tasks && isTaskMethod(req.body?.method)) || (skillSet && isSkillMethod(req.body?.method))) && claimsModern()) {
      const lac = new AbortController();
      responseOn(res, "close", () => lac.abort());
      const refusal = await modernLadderRefusal(req, lac.signal);
      if (refusal) return writeWebResponse(res, refusal, lac.signal);
    }
    if (tasks && isTaskMethod(req.body?.method)) {
      const taskId = req.body?.params?.taskId;
      // The keys the request proves: a credits sign-in it carried (verified by
      // src/mcp-oauth.js), and its address; never a payment header, which no
      // paywall verified on a task read (src/dispatch-caller.js provenCallerKeysOf).
      const creditsKeyId = creditsLoopback && typeof req.mcpCreditsGrant?.keyId === "string" ? req.mcpCreditsGrant.keyId : null;
      const hold = readHold(jobReadBudget, { id: typeof taskId === "string" && taskId ? `task:${taskId}` : null, who: provenCallerKeysOf(req, { creditsKeyId }) });
      try {
        const handled = await handleTaskRpc(req.body, req, hold);
        if (hold.busy) return res.status(503).set({ "Retry-After": String(JOB_READ_BUSY_RETRY_SECONDS), "Cache-Control": "no-store" }).json(handled);
        // 2026-07-28 HTTP: a missing required client capability is a 400; every
        // other task answer, and every answer to a 2025-era request, is a 200.
        // A large result is written in slices from the record (sendJson).
        res.status(modern && handled.error?.code === TASK_MISSING_CAPABILITY ? 400 : 200);
        return await sendJson(res, handled, hold.pace());
      } finally { hold.release(); }
    }
    // Skills (io.modelcontextprotocol/skills): skills/list and skills/get are
    // static answers over the skill set built at mount, answered here because
    // the installed SDK has no such methods. Behind the per-IP limiter above.
    // With skills off they fall through to the SDK's method-not-found.
    if (skillSet && isSkillMethod(req.body?.method)) {
      const answer = handleSkillsRpc(req.body, skillSet);
      // A notification gets no JSON-RPC reply: an empty 202, as the SDK transport answers one.
      return answer ? res.status(200).json(answer) : res.status(202).end();
    }
    const isInitialize = req.body?.method === "initialize";
    const isDiscover = req.body?.method === "server/discover";
    // The answers that show capabilities, initialize (2025 era) and
    // server/discover (2026-07-28), advertise skills whenever they are armed,
    // whatever the client declared: a host gates skills/list on the server's
    // advertised extension (the SDK's SkillsExtension declares it the same
    // way), and Claude Code sends server/discover without declaring it, so an
    // advertisement that waited for the client's declaration was never seen.
    const skillsCaps = Boolean(skillSet);
    // R-11 outer gate #2: global in-flight transport ceiling, BEFORE building
    // the server/transport (bounds allocation under an initialize/malformed flood).
    if (!payingCalls && mcpInFlight >= MCP_MAX_CONCURRENT) {
      return res.status(503).json({ jsonrpc: "2.0", error: { code: -32000, message: "MCP endpoint is at capacity - retry shortly." }, id: req.body?.id ?? null });
    }
    // Adoption telemetry: every MCP session announces its client at
    // initialize (e.g. "claude-ai", "claude-code"), or in the envelope of a
    // 2026-07-28 server/discover. In-memory since boot.
    const ci = isInitialize ? req.body?.params?.clientInfo : isDiscover ? req.body?.params?._meta?.[CLIENT_INFO_META_KEY] : null;
    if (ci?.name && mcpClients.size < 500) {
      // clientInfo is attacker-controlled — sanitize before it lands in the log
      // line OR the in-memory telemetry map (audit F24).
      const key = logSafe(`${ci.name}@${ci.version || "?"}`, 80);
      mcpClients.set(key, (mcpClients.get(key) || 0) + 1);
      console.log(`[mcp] ${isInitialize ? "initialize" : "discover"} from ${key}`);
    }
    if (payingCalls) payingCalls.built = true; else mcpInFlight++;
    let deadlineTimer = null;
    const ac = new AbortController();
    let transport = null;
    let run = null;
    try {
      const heartbeatToken = typeof req.headers["x-heartbeat-token"] === "string" ? req.headers["x-heartbeat-token"] : null;
      // A search the operator runs (a valid X-Operator-Token, read by the
      // host's quietMiss) records no find-miss; the answer is keyed on that
      // header, and the operator's is private, no-store.
      res.vary("X-Operator-Token");
      const quiet = req.headers["x-operator-token"] !== undefined && Boolean(quietMiss(req));
      if (quiet) res.set("Cache-Control", "private, no-store");
      // A connector grant (src/mcp-oauth.js, resolved from this request's
      // bearer before this handler) pays this request's paid calls from credits.
      // ?tool_names=underscore lists each tool under a name of letters, digits,
      // _ and - only, for a host that refuses a dot in a tool name
      // (plainToolName); every call resolves either spelling.
      const plainNames = req.query?.tool_names === PLAIN_TOOL_NAMES_VALUE;
      let ownTraffic = quiet;
      try { ownTraffic = quiet || Boolean(isOwnTraffic(req)); } catch { ownTraffic = true; }
      const serverOpts = { onSearch: (task, matched) => onSearch(req, task, matched), skillsCaps, reqHeaders: req.headers, payingCalls, quiet, ownTraffic, grant: grantOfReq, plainNames, largeBody: readOnLargePath(req) };
      // Client disconnect: abort in-flight handler work AND close the transport
      // (F14) — not just close the transport while the handler keeps running.
      // An answer that began to arrive was delivered, as on an HTTP route: a
      // caller who reads it and hangs up is owed nothing.
      responseOn(res, "close", () => { if (res.headersSent) noteDelivered(ac.signal); ac.abort(); try { transport?.close(); } catch { /* already closing */ } });
      if (modern) {
        // 2026-07-28: the SDK's handler validates the envelope and the
        // standard headers, answers server/discover, and builds this
        // request's server from the factory, which reads this context.
        const webReq = await toWebRequest(req, req.body, { signal: ac.signal });
        run = mcpRequestContext.run({ ip, signal: ac.signal, heartbeatToken, serverOpts }, () => modernHandler().fetch(webReq, { parsedBody: req.body }))
          .then((response) => writeWebResponse(res, response, ac.signal));
      } else {
        // The 2025-era transport answers JSON here (enableJsonResponse) but
        // refuses with 406 a POST whose Accept does not name both JSON and
        // SSE. A client that accepts JSON (Accept missing, */*, or
        // application/json alone) gets the JSON answer instead.
        const accept = lenientMcpAccept(req.headers.accept);
        if (accept) req.headers.accept = accept;
        transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await buildServer(ip, ac.signal, heartbeatToken, serverOpts).connect(transport);
        run = transport.handleRequest(req, res, req.body);
      }
      // R-11/F14: per-request deadline. On fire, abort the handler and close the
      // transport so it settles, then (in finally) await that settle before the
      // slot is released — mcpInFlight never undercounts truly-live work.
      const deadline = new Promise((_, reject) => {
        deadlineTimer = setTimeout(() => {
          ac.abort();
          try { transport?.close(); } catch { /* already closing */ }
          reject(Object.assign(new Error("mcp request deadline exceeded"), { __deadline: true }));
        }, MCP_REQ_DEADLINE_MS);
      });
      await Promise.race([run, deadline]);
    } catch (err) {
      if (!res.headersSent) {
        // A tools/call that fails at the TRANSPORT used to be a JSON-RPC
        // -32603 ("mcp request deadline exceeded"), which MCP hosts show as a
        // bare "Error occurred during tool execution" with no reason. For a
        // tool call the answer is a tool RESULT that says what happened; other
        // methods keep the JSON-RPC error. Every such failure is logged.
        const method = String(req.body?.method || "?");
        const tool = logSafe(String(req.body?.params?.name || ""), 60);
        const cls = err.__deadline ? "deadline" : "internal";
        console.warn(`[mcp] ${logSafe(method, 40)} failed class=${cls}${tool ? ` tool=${tool}` : ""}`);
        if (method === "tools/call" && req.body?.id != null) {
          // Only a call that carried no payment is certainly uncharged; a
          // call with an MPP credential or an x402 payment the reader accepts
          // (the one payOverX402 replays) may have settled server-side, and
          // is answered as the paid loopback's own cut-off is.
          let paid = false;
          try {
            const meta = req.body?.params?._meta;
            paid = Boolean(credentialHeaderFromMeta(meta)) || (Boolean(x402Loopback) && Boolean(readPaymentFromMeta(meta).payment));
          } catch { paid = false; }
          const label = `Agent402${tool ? ` (${tool})` : ""}`;
          const text = err.__deadline
            ? connectorCutoffText({ label, seconds: Math.round(MCP_REQ_DEADLINE_MS / 1000), paid })
            : `${label}: the connector hit an internal error handling this call (${mcpAnswerText(err, 120)}). ${paid ? PAID_CUTOFF_TEXT : `${UNPAID_CUTOFF_TEXT} Retry shortly.`}`;
          // A 2026-07-28 result names its kind (resultType); a 2025 one never did.
          res.status(200).json({ jsonrpc: "2.0", id: req.body.id, result: { ...(modern ? { resultType: "complete" } : {}), content: [{ type: "text", text }], isError: true } });
        } else {
          res.status(err.__deadline ? 504 : 500).json({ jsonrpc: "2.0", error: { code: -32603, message: mcpAnswerText(err) }, id: req.body?.id ?? null });
        }
      }
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      // F14: release the slot only AFTER the underlying handler has actually
      // terminated (bounded by MCP_DRAIN_MS), not merely when the deadline won
      // the race. Aborting + closing the transport above makes it settle fast.
      if (run) await Promise.race([run.catch(() => {}), new Promise((r) => setTimeout(r, MCP_DRAIN_MS))]);
      if (payingCalls) endPaying(); else mcpInFlight--;
    }
  });

  // The server card at the location the extension reserves (<endpoint>/server-card),
  // plus any alias a caller names (the main connector's /.well-known path). A
  // scoped profile (/mcp/sec) has no card: its description would be the catalog's.
  if (!profile) {
    const sendCard = (mediaType) => (_req, res) => {
      const card = mcpServerCard({ baseUrl, path, toolCount: tools.size, mpp: payWires ? Boolean(payWires.mpp) : mppMethodsSummary().enabled });
      res.set("Cache-Control", "public, max-age=300").set("Access-Control-Allow-Origin", "*").type(mediaType).send(JSON.stringify(card, null, 2));
    };
    app.get(`${path}/server-card`, sendCard(SERVER_CARD_MEDIA_TYPE));
    for (const alias of serverCardAliases) app.get(alias, sendCard("application/json"));
  }

  // Every listed tool's definition fingerprint (src/mcp-fingerprints.js),
  // from the same listing tools/list answers (?tool_names=underscore for the
  // plain-names listing, ?signed_in=1 for the one an app signed in to credits is
  // given). Free, no state, signed while a receipt key is loaded.
  app.get(`${path}${FINGERPRINTS_SUBPATH}`, (req, res) => {
    const plain = req.query?.tool_names === PLAIN_TOOL_NAMES_VALUE;
    const doc = fingerprintsDocument({ tools: listingFor(plain, req.query?.signed_in === "1"), endpoint: `${baseUrl}${path}`, baseUrl, plainNames: plain, priceOf: listedPriceOf, signed: signedFingerprints });
    res.set("Cache-Control", "public, max-age=300").set("Access-Control-Allow-Origin", "*").type("application/json").send(JSON.stringify(doc, null, 2));
  });

  // Stateless servers have no notification stream or session to manage. A
  // person who opens the connector URL in a browser (an HTML Accept, no MCP
  // session) is sent to the connector's setup page; a client keeps the 405.
  app.get(path, (req, res) => (/text\/html/i.test(String(req.get("accept") || "")) && !req.get("mcp-session-id")
    ? res.redirect(302, MCP_CONNECTOR_PAGE)
    : res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: `This MCP endpoint is stateless: POST JSON-RPC messages to ${path}.` },
    id: null,
  })));
  app.delete(path, (_req, res) => res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Stateless endpoint - no session to terminate." },
    id: null,
  }));
}
