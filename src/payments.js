import { pushAll } from "./spread-safe.js";
import { readJsonCapped } from "./capped-body.js";
import { isRepeatUseSlug, baseSolanaFirst } from "./repeat-use-tools.js";
import { MAX_ACCEPTS_PER_402, CAP_DROP_FIRST, capAccepts, summarizeCapDrops, setCapDropReport, capDropReport, capDroppedLogClause, summarizeWithheld, setWithheldReport, withheldReport, withheldLogClause } from "./accepts-cap.js";
import { installNetworkHintTailor, tagTailorSource } from "./network-hint.js";
import { LNBTC_MAINNET } from "./x402-lnbtc.js";
export { MAX_ACCEPTS_PER_402, CAP_DROP_FIRST, capAccepts };
import { withoutReadTimeOutput } from "./read-time.js";
import { withoutNextOutput } from "./next-call.js";
import { usdToBaseUnits } from "./base-units.js";
import { stashVerifiedPayment, verifiedPaymentOf } from "./verified-payment.js";
import { defaultSolanaRpcs } from "./rpc-terms.js";
import { handlerInputOf } from "./handler-input.js";
import { boundedResponseSchemaFor, boundedSchema } from "./openapi-schema.js";
import { encodePaymentRequiredHeader, decodePaymentRequiredHeader } from "@x402/core/http";
import { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer } from "@x402/express";
import { registerPhaseTimingHooks } from "./paid-phase-timing.js";
import { createGuardedInit, withGuardedInit } from "./x402-boot-init.js";
import { scheduleBazaarRouteCheck, withBazaarHidden } from "./bazaar-route-check.js";
import { x402ResourceServer, FacilitatorResponseError } from "@x402/core/server";
// Every facilitator client is built from FacilitatorClient: the stock client
// plus the per-host key FACILITATOR_HOST_KEYS names (none listed: the stock
// client, unchanged). scripts/test-facilitator-host-keys.js fails a stock
// client built anywhere else in src/.
import { FacilitatorClient, facilitatorHostKeysBootLines } from "./facilitator-host-keys.js";
import { settledFirstOf } from "./settle-first.js";
import { installAcceptOutputSchema, withOutputSchemaOnFirstAccept, outputSchemaFromExtensions, acceptOutputSchemaEnabled } from "./accept-output-schema.js";
import { isCashcatRequirement, cashcatOptionFor, installCashcatOptionFilter, cashcatBootGate, setCashcatAccept, cashcatAcceptRequested, cashcatAcceptOn, isCashcatOption, CASHCAT_ACCEPT_JSON_BYTES, cashcatSettleFloorUnits, setCashcatRouteCounter, underCashcatFloor } from "./cashcat-accept.js";
import { cashcatGasBreaker } from "./cashcat-gas-breaker.js";
import { avmSubcentGateEnabled, installAvmSubcentGate, noteAvmSettleRefusal, startAvmSponsorshipRefresher, REFRESH_MS as AVM_SPONSORSHIP_REFRESH_MS } from "./avm-sponsorship.js";
import { isBillingRefusalReceipt, pendingSettleRefusal, withPendingSettleRefusal, unconfirmedSettleRefusal, unconfirmedSettleReceipt, railTxOf } from "./payment-reject.js";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { UptoEvmScheme } from "@x402/evm/upto/server";
import { pinFacilitatorSigners } from "./upto-signer.js";
import { attributionTailOf, ATTRIBUTIONS, COINGECKO_ATTRIBUTION, withoutLicenseFields, withoutAnswerOnlyFields } from "./data-attribution.js";
import { isBinaryListing, listingMimeTypeOf, binaryOutputExample, binaryOutputSchema, binaryListingsEnabled, withBinaryOutputType, JSON_MIME } from "./tool-media-type.js";
import { createUptoGasBudget, uptoGasVerifyCheck, uptoGasPlaceCheck, uptoGasRunCanceled, uptoGasSettleFailed, uptoGasBookNote, uptoGasBookRecovered, UPTO_GAS_CHECK_REFUSAL } from "./upto-gas-budget.js";
import { uptoNetworksWanted, uptoListedByName, gasSponsoringWanted, gasSponsoringKeys, gasSponsoringDeclarations, declaresUptoGasSponsoring, uptoNetworkKept, uptoExtensionsByNetwork as uptoExtensionsOf, createGasSponsoringRefresher } from "./upto-gas-sponsoring.js";
import { installSettlePreference, registerSettlePreference } from "./settle-preference.js";
import { createSvmFacilitatorSplit, parseSvmShare, SOLANA_MAINNET as SVM_SPLIT_NETWORK, SVM_REQUOTE_SENTENCE } from "./svm-facilitator-split.js";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { ExactAvmScheme } from "@x402/avm/exact/server";
import { ALGORAND_MAINNET_CAIP2 } from "./avm-network.js";
import { convertToTokenAmount, numberToDecimalString } from "@x402/core/utils";
import { confirmStellarPayment, settlePayerOf, settleTxOf, settleWithStellarFallback, stellarAddressCredentialsOf, stellarSignedPaymentOf } from "./stellar-confirm.js";
import { clarifySvmSettleFailure } from "./svm-clarify.js";
import {
  bazaarResourceServerExtension,
  declareDiscoveryExtension,
  sanitizeTags,
} from "@x402/extensions/bazaar";
import {
  BUILDER_CODE,
  builderCodeResourceServerExtension,
  declareBuilderCodeExtension,
} from "@x402/extensions/builder-code";
import { declarePaymentIdentifierExtension, PAYMENT_IDENTIFIER } from "@x402/extensions/payment-identifier";
import { normalizePayerAddress, paymentSchemeOf } from "./payer.js";
import { x402EvmOnly, RAILS, GATED_RAILS, RETIRED_RAILS, railKey } from "./rails.js";
import { isUnreadShareSlug } from "./tools/crawl-large-price.js";
import { signingHalted } from "./signing-halt.js";
import { networkPriceFloors, applyNetworkFloor, networkFloorUsd, robinhoodRelayerMinPriceUsd, inkRelayerMinPriceUsd, ownRelayerMinPriceUsd } from "./network-floors.js";
import { installFacilitatorDiagnostics, labelFacilitatorErrors } from "./facilitator-diagnostics.js";
import { isAlreadyOnChainSettleError, recoverAlreadyOnChain } from "./settle-onchain-proof.js";
import { pendingSettleApplies, confirmPendingSettle, notePendingSettleAnswers, takePendingAnswers, peekPendingAnswers, pendingSettleTxOf, pendingTxsOf } from "./pending-settle.js";
import { lateSettleHolder, OWED_ELSEWHERE, ownSettledStellarTx, registerSettlementClaimHooks, registerSettlementClaimRelease, recoveredTxHeldElsewhere, releasingClaimsOnRefusal, settledRefundOwedResult, txServedElsewhere } from "./settlement-claims.js";
import { randomUUID } from "node:crypto";
import { registerFirstCallAllowanceSettleHook } from "./first-call-allowance.js";
import { returningWalletEnabled, returningWalletRouteRefusal, returningWalletQuote, proveReturningWallet, returningWalletSettleDecision, noteReturningWalletAccept, RETURNING_WALLET_MISMATCH } from "./returning-wallet.js";
import { NOT_CHARGED } from "./not-charged.js";
import { cheaperRetryEnabled, cheaperRetryRouteRefusal, cheaperRetryQuote, cheaperRetrySettleDecision, CHEAPER_RETRY_MISMATCH } from "./cheaper-retry.js";
import { upstreamKeyOffered, upstreamKeyQuoteOf } from "./upstream-key.js";
import { registerLateSettleHook, settleMayStillLand } from "./late-settlements.js";
import { base64BytesOf } from "./base64-bytes.js";
import { RAW_SETTLE_RECEIPT } from "./settle-fault.js";
import { chargeCancelledForClientGone, registerSettleSentHook, settleSentWhileConnected, CLIENT_GONE_TEXT } from "./hangup-settlement.js";
import { markCoveredRunSettled } from "./inflight-cover.js";
import { ARC_CAIP2, ARC_USDC, ARC_PROFILE, CIRCLE_LABEL, CircleFacilitatorClient, circleClientFromEnv, circleKeyConfigured, withoutArcKinds, arcContractWalletsEnabled, isContractWalletPayment, CIRCLE_EVM_LABEL, CIRCLE_EVM_FALLBACK_NETWORKS, CIRCLE_EVM_FALLBACK_PROFILES, circleEvmFallbackEnabled, circleEvmFallbackFromEnv } from "./circle-facilitator.js";
import { markGatedRailOffered } from "./gated-rails.js";
import { BNB_CAIP2, BNB_FACILITATOR_LABEL, bnbAcceptJsonBytes, bnbRailEnabled, bnbRailRefusal, bnbToken } from "./bnb-rail.js";
import { dropsBnbAccepts } from "./bnb-buyer-versions.js";
import { gatedRailWasOffered, recordGatedRailOffered } from "./gated-rail-history.js";
import { shared } from "./shared-limits.js";
import { limiterKey } from "./rate-limit.js";
import { spendsBeforeSettlement, isLongRunningSlug } from "./composite-spend-guard.js";
import { hasLastingEffect, defHasLastingEffect } from "./hangup-forgiveness.js";
import { withSettleDemotion, isFundsRefusal, demotedList, settleAttemptOf, noteSettleAsked } from "./settle-demotion.js";
import { screenStellarBeforeSettle } from "./own-settler-screen.js";
import { isComplianceSettleRefusal, isOwnScreenRefusal, noteComplianceRefusal, complianceRefusedResult } from "./settle-compliance.js";
import { recordSanctionsEvent } from "./sanctions-events.js";
import { withSettleDeadline, noteSettleContext, settleDeadlineStopOf, noteCappedRequest, deadlineEligible, SETTLE_DEADLINE_NETWORKS } from "./settle-deadlines.js";
import { createRobinhoodOrder, stateDbOrderStore, withRobinhoodGasOrder, ownFirstAttemptOf, ownRefusedOf, facilitatorRetryOf, withOwnRefusalMemo } from "./robinhood-order.js";
import { toolFailureMonitor, setDemotedReader } from "./tool-failure-monitor.js";
import { isPaymentVerdictReason, isUsedAuthorizationReason } from "./settle-verdict.js";
import { setPublicIndexBootFacilitator, setPublicIndexOfferedChains, publicIndexUnofferedWarnings } from "./facilitator-public-index.js";
import { isGatewayBatchedPayment, GATEWAY_KIND_NAME } from "./gateway-wire.js";
import { GatewayNanopaymentsClient, createGatewayPendingBook, gatewayAcceptFields, gatewayKindAssetMatches, gatewayAcceptJsonBytes, GATEWAY_BUDGET_FREE_CAIP2, GATEWAY_EXTRA_RESERVE_BYTES, gatewayNanopaymentNetworks, gatewayNanopaymentsEnabled, gatewayPendingFile, installGatewayRouting, setGatewayOffer, startGatewayBalanceWatch, startGatewayPendingResolver, byTransferIdAnyCase, gatewayTransferId, GATEWAY_DOMAINS } from "./gateway-nanopayments.js";
import { existsSync } from "node:fs";
import { refusingHook, passingHook, HOOK_NAMES, ARC_CONTRACT_WALLET_CHECK_FAILED, WALLET_CHECK_FAILED } from "./x402-hook-guard.js";
import { responseOnce } from "./response-events.js";
import { verifyFailureLine, payerNamedBy } from "./verify-failure-log.js";
import { createRailRecheck, railRecheckSettings } from "./rail-recheck.js";
import { bootReadSettings, readSupportedAtBoot } from "./boot-supported-read.js";
import { createRailWatch, railWatchSettings } from "./rail-watch.js";
import { svmPaymentAuthority, isSvmNetwork } from "./svm-payer.js";
import { mcpX402Dispatch, mcpX402Knows } from "./mcp-x402-routes.js";
import { batchSettlementRequested, batchNetworksWanted, batchNetworksListed, batchStoreMode, makeBatchStores, selectBatchNetworks, newBatchScheme, setBatchOffer, startBatchManagers, batchIntervals } from "./batch-settlement.js";
import { blockedWalletAmong } from "./wallet-blocklist-extra.js";
import { paymentNonceShapeRefusal, NONCE_SHAPE_REASON } from "./payment-nonce-shape.js";
import { rememberHint as rememberNonceHint } from "./verify-hint.js";

// Supported networks. EVM chains use eip155: CAIP-2 IDs; Solana uses the
// solana: genesis-hash CAIP-2. Adding a chain = register its scheme + list
// it in `accepts`. Only chains a facilitator can settle are safe to add.
// Chains missing from @x402/evm's built-in asset registry are fine too —
// a money parser supplies the asset + on-chain-verified EIP-712 domain
// (the Monad/Celo mechanism, generalized in TIER1_USDC below).
const EVM_NETWORKS = {
  base: "eip155:8453",
  polygon: "eip155:137",
  arbitrum: "eip155:42161",
  // Monad (EVM L1, chain 143). Native Circle USDC is in @x402/evm's built-in
  // asset registry (eip155:143 → 0x754704Bc059F8C67012fEd69BC8A327a5aafb603),
  // so the standard exact/USDC path settles it — no custom money parser.
  // Settlement routes to Monad's DEDICATED facilitator (MONAD_FACILITATOR_URL,
  // wired below) — PayAI/CDP do not advertise eip155:143. OPT-IN: offered only
  // when `monad` is listed in PAYMENT_NETWORKS.
  monad: "eip155:143",
  // Celo (EVM L2, chain 42220). Native Circle USDC, but NOT in @x402/evm's
  // built-in asset registry — and like Monad its on-chain EIP-712 name is
  // "USDC" (verified via forno.celo.org 2026-07-20), so it uses the custom
  // money parser + the Celo-operated facilitator wired below
  // (api.x402.celo.org, keyless, advertises exact/eip155:42220). OPT-IN:
  // offered only when `celo` is listed in PAYMENT_NETWORKS.
  celo: "eip155:42220",
  // Tier 1 expansion (2026-07-20, all settled by PayAI — already a client in
  // multi-chain mode, so routing is automatic; assets + EIP-712 domains
  // verified on-chain, see TIER1_USDC). OPT-IN via PAYMENT_NETWORKS.
  avalanche: "eip155:43114",
  sei: "eip155:1329",
  // Optimism (OP mainnet, chain 10). Native Circle USDC with the STANDARD
  // "USD Coin" v2 domain (verified on-chain 2026-07-28 via mainnet.optimism.io)
  // but absent from @x402/evm's registry, so it rides the TIER1_USDC parser.
  // Settlement routes to Solvador (the keyed client wired below) — the ONLY
  // facilitator we have that settles eip155:10; CDP/PayAI do not. Solvador
  // charges per settlement past a free tier, so this chain carries a
  // NETWORK_PRICE_PREMIUMS entry per the fee-charging-primary pricing rule. OPT-IN via PAYMENT_NETWORKS.
  optimism: "eip155:10",
  "base-sepolia": "eip155:84532",
  // Robinhood Chain (Arbitrum Orbit L2, EVM-equivalent, AI-native RWA chain).
  // NOT in @x402/evm's built-in USDC registry, and settles a non-Circle
  // stablecoin (USDG / Global Dollar) via a configured external settlement
  // facilitator, so it uses the custom money parser + facilitator wired below.
  // OPT-IN only: it settles nothing unless `robinhood` is listed in
  // PAYMENT_NETWORKS, so the working USDC path is untouched by default.
  robinhood: "eip155:4663",
  // Arc (Circle's EVM L1, chain 5042). Native USDC at 0x3600...0000 with the
  // "USDC" v2 domain (verified on chain 2026-10-20), priced through
  // TIER1_USDC. Settled by Circle's facilitator only (src/circle-facilitator.js),
  // so it is offered only while CIRCLE_FACILITATOR_API_KEY is set and Circle's
  // /supported lists exact on eip155:5042. With the key set it joins any
  // multi-chain PAYMENT_NETWORKS list (see enabledNetworks).
  arc: "eip155:5042",
  // Ink (OP Stack L2, chain 57073). Native Circle USDC with the "USDC" v2
  // domain (verified on chain 2026-11-06), priced through TIER1_USDC. Settled
  // only through the operator's ordered INK_FACILITATOR_URL list (no default;
  // the Robinhood shape without our own relayer): unset, Ink is never offered,
  // even when listed in PAYMENT_NETWORKS. A gated rail (src/rails.js).
  ink: "eip155:57073",
  // BNB Chain (eip155:56, an 18-decimal dollar token with EIP-3009). Its
  // switch is BNB_RAIL=on (src/bnb-rail.js): unset, it is never configured,
  // even when listed in PAYMENT_NETWORKS. Settled by PayAI alone, and offered
  // only when PayAI's /supported lists it. A gated rail (src/rails.js).
  bnb: BNB_CAIP2,
};
const SVM_NETWORKS = {
  solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
};
const STELLAR_NETWORKS = {
  stellar: "stellar:pubnet",
};
const AVM_NETWORKS = {
  // Algorand mainnet (CAIP-2: the first 32 characters of the base64 genesis
  // hash, src/avm-network.js; the full-hash spelling is read as an alias).
  // USDC is ASA 31566704, resolved by @x402/avm's built-in asset config, so
  // no custom money parser. Settlement via the GoPlausible-operated
  // facilitator (keyless /supported verified 2026-07-10); fee-sponsored, so
  // buyers don't need ALGO for gas.
  algorand: ALGORAND_MAINNET_CAIP2,
};
// Exported for scripts/test-rails.js: the copy layer (src/rails.js) must
// advertise every mainnet rail this file can settle — the test cross-checks.
export const NETWORKS = { ...EVM_NETWORKS, ...SVM_NETWORKS, ...STELLAR_NETWORKS, ...AVM_NETWORKS };

/**
 * ROBINHOOD_CASHCAT_ACCEPT=on (src/cashcat-accept.js): the boot gate reads the
 * Permit2 contract, the x402 Permit2 proxy and the token on chain; on, the
 * quote starts, CASHCAT payments are routed to our own relayer only and the
 * accept joins eligible routes. A refusal is logged with its reason and
 * changes nothing else.
 */
async function enableCashcatAccept({ primary, relayer, treasury, rpcUrl, env = process.env } = {}) {
  try {
    const { jsonRpcCaller, createPoolReader, createCashcatQuoter } = await import("./cashcat-quote.js");
    const call = rpcUrl ? jsonRpcCaller(rpcUrl) : null;
    const codeOf = rpcUrl ? async (address) => {
      const r = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }), signal: AbortSignal.timeout(5000) });
      const j = await readJsonCapped(r);
      if (j?.error) throw new Error(String(j.error.message || "rpc error").slice(0, 80));
      return j?.result;
    } : null;
    const gate = await cashcatBootGate({ env, robinhoodOffered: true, relayerReady: !!relayer, codeOf, call });
    if (!gate.on) return false;
    const { withCashcatRouting } = await import("./robinhood-cashcat-routing.js");
    withCashcatRouting(primary, relayer);
    cashcatGuard = (await import("./robinhood-cashcat-routing.js")).guardCashcatFallbacks;
    // The reader confirms the pinned pools and the token's pinned code at
    // every discovery (src/cashcat-quote.js); a changed code withdraws the quote.
    setCashcatAccept({ quoter: createCashcatQuoter({ reader: createPoolReader(call, { codeOf }) }), treasury });
    // The gas breaker, shared across replicas through the state database.
    const { createCashcatGasBreaker, setCashcatGasBreaker, stateDbCashcatGasStore } = await import("./cashcat-gas-breaker.js");
    setCashcatGasBreaker(createCashcatGasBreaker({ store: await stateDbCashcatGasStore().catch(() => null) }));
    console.log("Robinhood Chain: CASHCAT accepted beside USDG (Permit2, settled by our own relayer; priced from the chain's own pools; left out of any 402 with no current quote)");
    return true;
  } catch (e) {
    console.warn(`WARNING: ROBINHOOD_CASHCAT_ACCEPT=on refused: ${String(e?.message || e).slice(0, 120)}; the CASHCAT accept stays off`);
    return false;
  }
}
/** The Robinhood fallback list, with CASHCAT payments kept to our relayer
 *  while the accept is on. */
let cashcatGuard = null;
function cashcatGuardedFallbacks(list) {
  // Set only once the accept is on (enableCashcatAccept).
  return cashcatGuard ? cashcatGuard(list) : list;
}

/** An ordered facilitator URL list from a comma-separated variable: trimmed,
 *  http(s) only, duplicates dropped (the first occurrence keeps its place). */
export function facilitatorUrlList(raw) {
  const out = [];
  for (const part of String(raw || "").split(",")) {
    const u = part.trim().replace(/(?<!\/)\/+$/, "");
    if (!u) continue;
    if (!/^https?:\/\/[^\s/]+/i.test(u)) { console.warn(`WARNING: ignoring facilitator URL that is not http(s): ${JSON.stringify(u).slice(0, 80)}`); continue; }
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

// Robinhood Chain settles USDG (Global Dollar), not Circle USDC, and @x402/evm
// has no default asset for chain 4663 — so we resolve the asset ourselves and
// route settlement to an external facilitator that advertises
// exact/eip155:4663/USDG at its /supported endpoint. The facilitator URL is
// operator-supplied via ROBINHOOD_FACILITATOR_URL (no default is baked in);
// the USDG EIP-712 domain (name/version) is likewise env-overridable and can be
// verified on-chain via scripts/rh-chain-probe.js before enabling.
const ROBINHOOD_CAIP2 = "eip155:4663";
// How often a listed Robinhood fallback that could not be reached is asked
// for its /supported again before it is tried.
// How often the facilitators' /supported is read again for the upto gas
// sponsoring keys the 402s declare.
const UPTO_GAS_REFRESH_MS = Math.max(250, Number(process.env.X402_UPTO_GAS_REFRESH_MS) || 10 * 60_000);
const ROBINHOOD_FALLBACK_RECHECK_MS = Math.max(1000, Number(process.env.ROBINHOOD_FALLBACK_RECHECK_MS) || 120_000);
// ROBINHOOD_FACILITATOR_URL is an ordered, comma-separated list. The first is
// the facilitator every Robinhood payment settles through, exactly as a single
// URL always has; the rest are its settle fallback (registerFacilitatorFailureHooks),
// tried in order only after the one before refused without moving the money.
// The offer, the scheme and what the buyer signs do not depend on the list.
const ROBINHOOD_FACILITATOR_URLS = facilitatorUrlList(process.env.ROBINHOOD_FACILITATOR_URL);
const ROBINHOOD_FACILITATOR_URL = ROBINHOOD_FACILITATOR_URLS[0] || "";
// Ink (eip155:57073): INK_FACILITATOR_URL is an ordered list with the same
// meaning as ROBINHOOD_FACILITATOR_URL (the first confirming /supported exact
// on eip155:57073 at boot settles, the rest are its settle fallback). No
// default: unset, Ink is not configured. INK_RELAYER_KEY adds our own relayer
// after the listed ones (the last settle fallback).
const INK_CAIP2 = "eip155:57073";
const INK_FACILITATOR_URLS = facilitatorUrlList(process.env.INK_FACILITATOR_URL);
// ROBINHOOD_RELAYER_KEY (our own relayer, src/robinhood-relayer.js): read at
// boot; a malformed key turns the feature off with a warning, never a crash.
function robinhoodRelayerKeySafe() {
  const k = String(process.env.ROBINHOOD_RELAYER_KEY || "").trim();
  if (!k) return "";
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(k)) { console.warn("WARNING: ROBINHOOD_RELAYER_KEY is not a 32-byte hex key - own Robinhood relayer off"); return ""; }
  return k.startsWith("0x") ? k : `0x${k}`;
}
/**
 * INK_RELAYER_KEY (our own Ink relayer, src/robinhood-relayer.js): its own
 * key, never the Robinhood one. One key per chain keeps each wallet to the
 * gas of one chain: a leaked key drains one chain's gas, each wallet's
 * low-water row reads one chain, and turning one chain off is removing one
 * variable. A key equal to ROBINHOOD_RELAYER_KEY is refused (Ink relayer off,
 * with a warning); a malformed one too. Never a crash.
 */
export function inkRelayerKeySafe(env = process.env) {
  const k = String(env.INK_RELAYER_KEY || "").trim();
  if (!k) return "";
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(k)) { console.warn("WARNING: INK_RELAYER_KEY is not a 32-byte hex key - own Ink relayer off"); return ""; }
  const norm = (x) => String(x || "").trim().toLowerCase().replace(/^0x/, "");
  if (norm(k) === norm(env.ROBINHOOD_RELAYER_KEY)) { console.warn("WARNING: INK_RELAYER_KEY is the same key as ROBINHOOD_RELAYER_KEY - own Ink relayer off (give Ink a wallet of its own)"); return ""; }
  return k.startsWith("0x") ? k : `0x${k}`;
}
// Monad (chain 143) settles native Circle USDC (in @x402/evm's registry, so the
// standard ExactEvmScheme handles it — no custom parser). But PayAI and CDP do
// NOT advertise eip155:143 at their /supported, so Monad must route to its own
// dedicated facilitator, which advertises exact/eip155:143. It's public + keyless
// (the molandak-operated facilitator from docs.monad.xyz/guides/x402), so a sane
// default is baked in; override with MONAD_FACILITATOR_URL. Advertises only
// Monad (143 + testnet 10143), so it wins that route without touching other rails.
const MONAD_CAIP2 = "eip155:143";
const MONAD_FACILITATOR_URL = (process.env.MONAD_FACILITATOR_URL || "https://x402-facilitator.molandak.org").trim();
// Monad's native Circle USDC reports name() = "USDC" on-chain (NOT the usual
// "USD Coin"), and the EIP-3009 transferWithAuthorization domain separator is
// built from that name. @x402/evm's built-in registry hardcodes "USD Coin" for
// eip155:143, so a buyer signs against the wrong domain and settlement fails
// ("unexpected_error"). We override the EIP-712 name to the real on-chain value
// via a money parser (same mechanism as Robinhood's USDG domain), so the accept
// advertises the correct { name, version } and the buyer signs a valid auth.
// Verified on-chain 2026-07-12: name()="USDC", version()="2", decimals=6.
const MONAD_USDC = {
  asset: (process.env.MONAD_USDC_ADDRESS || "0x754704Bc059F8C67012fEd69BC8A327a5aafb603").trim(),
  decimals: 6,
  name: (process.env.MONAD_USDC_EIP712_NAME || "USDC").trim(),
  version: (process.env.MONAD_USDC_EIP712_VERSION || "2").trim(),
};
// Celo (chain 42220) settles native Circle USDC via the Celo-operated
// facilitator at api.x402.celo.org (keyless /supported verified 2026-07-20,
// advertises exact/eip155:42220 at x402 v2). @x402/evm has no default asset
// for 42220, and the on-chain EIP-712 name is "USDC" (not "USD Coin") —
// verified via forno.celo.org: name()="USDC", version()="2", decimals=6,
// EIP-3009 TRANSFER_WITH_AUTHORIZATION_TYPEHASH present — so a money parser
// supplies both the asset and the correct signing domain.
const CELO_CAIP2 = "eip155:42220";
const CELO_FACILITATOR_URL = (process.env.CELO_FACILITATOR_URL || "https://api.x402.celo.org").trim();
// The Celo facilitator's /supported and /verify are keyless, but /settle
// requires an X-API-Key (observed live 2026-07-20: 401 "Missing X-API-Key";
// their docs don't mention it yet). Keys are free + self-service: sign a
// no-gas message with any wallet at https://x402.celo.org (POST /api/keys,
// SIWE-style; key shown once, prefix x402_…; rotate on the same page). The
// key is rate-limit/account identity only — settle is NOT payTo-bound.
const CELO_FACILITATOR_KEY = (process.env.CELO_FACILITATOR_KEY || "").trim();
const CELO_USDC = {
  asset: (process.env.CELO_USDC_ADDRESS || "0xcebA9300f2b948710d2653dD7B07f33A8B32118C").trim(),
  decimals: 6,
  name: (process.env.CELO_USDC_EIP712_NAME || "USDC").trim(),
  version: (process.env.CELO_USDC_EIP712_VERSION || "2").trim(),
};
const USDG = {
  asset: (process.env.ROBINHOOD_USDG_ADDRESS || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168").trim(),
  decimals: 6,
  // EIP-712 domain used to sign the transferWithAuthorization. Defaults are
  // best-effort; verify against USDG.eip712Domain() on chain 4663 and override
  // ROBINHOOD_USDG_EIP712_NAME / ROBINHOOD_USDG_EIP712_VERSION if they differ.
  name: (process.env.ROBINHOOD_USDG_EIP712_NAME || "Global Dollar").trim(),
  version: (process.env.ROBINHOOD_USDG_EIP712_VERSION || "1").trim(),
};

// An ExactEvmScheme that settles USDG on Robinhood Chain: the money parser turns
// a dollar price into a USDG AssetAmount, bypassing @x402/evm's USDC-only
// default-asset lookup (which throws for chain 4663).
export function makeUsdgScheme() {
  return new ExactEvmScheme().registerMoneyParser((amount, network) => {
    if (String(network) !== ROBINHOOD_CAIP2) return null;
    return {
      amount: convertToTokenAmount(numberToDecimalString(amount), USDG.decimals),
      asset: USDG.asset,
      extra: { name: USDG.name, version: USDG.version },
    };
  });
}

// Monad USDC with the CORRECT on-chain EIP-712 name ("USDC", not @x402/evm's
// registry default "USD Coin"). Same override mechanism as makeUsdgScheme — the
// asset address is unchanged (Circle USDC), only the signing domain is fixed.
function makeMonadUsdcScheme() {
  return new ExactEvmScheme().registerMoneyParser((amount, network) => {
    if (String(network) !== MONAD_CAIP2) return null;
    return {
      amount: convertToTokenAmount(numberToDecimalString(amount), MONAD_USDC.decimals),
      asset: MONAD_USDC.asset,
      extra: { name: MONAD_USDC.name, version: MONAD_USDC.version },
    };
  });
}

// Tier 1 chains (Avalanche / Sei): USDC deployments @x402/evm's
// registry lacks, with EIP-712 domains verified on-chain 2026-07-20. Sei's
// trap: the prominent "USDC" there is Noble's IBC bridge WITHOUT EIP-3009 —
// the address below is Circle's native deployment (name "USDC", the
// Monad/Celo-style domain). One table + one factory replaces per-chain
// copies of the Monad/Celo parser shape.
const TIER1_USDC = {
  "eip155:43114": { asset: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", decimals: 6, name: "USD Coin", version: "2" }, // Avalanche C-Chain, native Circle
  "eip155:1329": { asset: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392", decimals: 6, name: "USDC", version: "2" }, // Sei, native Circle (NOT Noble's 0x3894…)
  "eip155:10": { asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6, name: "USD Coin", version: "2" }, // Optimism, native Circle (verified 2026-07-28)
  // Arc: @x402/evm's registry carries the same row; pinned here so a registry
  // change can never move the asset or domain the Circle preflight checks.
  // (Same values as ARC_USDC in src/circle-facilitator.js; scripts/test-arc-rail.js pins both.)
  "eip155:5042": { asset: "0x3600000000000000000000000000000000000000", decimals: 6, name: "USDC", version: "2" }, // Arc, native USDC (verified 2026-10-20)
  // Ink: native Circle USDC, standard EIP-3009 (name() "USDC", version() "2",
  // decimals 6, TRANSFER_WITH_AUTHORIZATION_TYPEHASH present; verified 2026-11-06).
  "eip155:57073": { asset: "0x2D270e6886d130D724215A266106e6832161EAEd", decimals: 6, name: "USDC", version: "2" },
  // BNB Chain: the one token the rail is offered in, 18 DECIMALS (src/bnb-rail.js).
  [BNB_CAIP2]: bnbToken(),
};
function makeTier1UsdcScheme(caip2) {
  const cfg = TIER1_USDC[caip2];
  return new ExactEvmScheme().registerMoneyParser((amount, network) => {
    if (String(network) !== caip2) return null;
    return {
      amount: convertToTokenAmount(numberToDecimalString(amount), cfg.decimals),
      asset: cfg.asset,
      extra: { name: cfg.name, version: cfg.version },
    };
  });
}

// ONE money table for EVERY scheme registered on a chain.
//
// The per-scheme factories above were written when `exact` was the only scheme,
// so the override lived on the factory rather than the chain. Adding `upto`
// registered the STOCK scheme with no parser, which falls back to
// @x402/evm's default-asset registry — and that registry has no entry for
// Celo, Robinhood, Optimism, Avalanche or Sei, so parsePrice THROWS on five of
// nine EVM rails.
//
// That is not a per-chain outage. buildPaymentRequirementsFromOptions has no
// per-option try/catch, so one throwing option aborts the WHOLE accepts array:
// a Base-priced route 500s because a Celo option threw. Site-wide, no
// payment-required header, nobody can pay - while /health stays green, so a
// healthcheck accepts the deploy.
//
// Keyed by chain, applied to whatever scheme is being registered, so a future
// scheme cannot silently miss the override the way upto just did.
function moneyOverrideFor(caip2) {
  if (caip2 === ROBINHOOD_CAIP2) return USDG;
  if (caip2 === MONAD_CAIP2) return MONAD_USDC;
  if (caip2 === CELO_CAIP2) return CELO_USDC;
  return TIER1_USDC[caip2] || null;
}
/** Apply the chain's money override to any EVM scheme instance. */
function withMoney(scheme, caip2) {
  const cfg = moneyOverrideFor(caip2);
  if (!cfg) return scheme;
  return scheme.registerMoneyParser((amount, network) => {
    if (String(network) !== caip2) return null;
    return {
      amount: convertToTokenAmount(numberToDecimalString(amount), cfg.decimals),
      asset: cfg.asset,
      extra: { name: cfg.name, version: cfg.version },
    };
  });
}

// Celo USDC with the CORRECT on-chain EIP-712 name ("USDC") and the asset
// address @x402/evm's registry lacks. Same override mechanism as Monad.
function makeCeloUsdcScheme() {
  return new ExactEvmScheme().registerMoneyParser((amount, network) => {
    if (String(network) !== CELO_CAIP2) return null;
    return {
      amount: convertToTokenAmount(numberToDecimalString(amount), CELO_USDC.decimals),
      asset: CELO_USDC.asset,
      extra: { name: CELO_USDC.name, version: CELO_USDC.version },
    };
  });
}

/** Which networks to accept. PAYMENT_NETWORKS="base,polygon,arbitrum" opts in;
 *  default is the single primary network (current behavior, zero change). The
 *  primary `network` is always included and listed first (it carries the Bazaar
 *  resource + is what the facilitator must support). */
let warnedArcWithoutKey = false;
let warnedInkWithoutUrl = false;
let warnedBnbOff = false;
// The Arc pending book (src/circle-pending.js), built only when Circle's
// client is; null otherwise. Read by /api/gateway-status as one word.
let circlePendingBook = null;
/** "off" without an Arc client, else ok / near_capacity / full / unresolved,
 *  read from the shared store (every replica answers the same word). The
 *  read is cached for a few seconds so a burst of status reads is one read. */
let pendingWordCache = { at: 0, word: null };
export async function circlePendingStatus({ now = Date.now(), ttlMs = 10_000 } = {}) {
  if (!circlePendingBook) return "off";
  if (pendingWordCache.word && now - pendingWordCache.at < ttlMs) return pendingWordCache.word;
  try {
    const word = await circlePendingBook.alarmStatus();
    pendingWordCache = { at: now, word };
    return word;
  } catch { return "unknown"; }
}
/** The pending book, for the operator route; null without an Arc client. */
export function circlePendingBookForOperator() { return circlePendingBook; }

// Batched settlements whose outcome Gateway left unknown, by authorization
// (src/gateway-nanopayments.js). One book per process, the store shared. It
// is loaded, and its resolver run, whenever the option is on OR a book may
// hold entries (a state database, or the book's file on disk), whatever the
// switch and Gateway's boot /supported read say: an entry booked before a
// switch-off or on a replica whose boot read failed is still resolved and
// still pages.
let gatewayPendingBookInstance = null;
async function gatewayPendingBook() {
  if (!gatewayPendingBookInstance) gatewayPendingBookInstance = createGatewayPendingBook({ onChange: () => { gatewayPendingWordCache = { at: 0, word: null }; } });
  return gatewayPendingBookInstance;
}
/** True when this process must load the pending book and run its resolver. */
export function gatewayPendingBookWanted(env = process.env) {
  if (gatewayNanopaymentsEnabled(env) || String(env.STATE_DATABASE_URL || "").trim()) return true;
  const file = gatewayPendingFile(env);
  try { return existsSync(file) || existsSync(`${file}.pending.ndjson`); } catch { return false; }
}
/** The book's own word, read from the shared store; "off" with no book, or
 *  with the switch off and nothing in the book, its journal or memory. */
// The word is read on the public status surface; held 10 s like the Arc
// pending word, so uncached requests cost no database read each.
let gatewayPendingWordCache = { at: 0, word: null };
export async function gatewayPendingStatus({ now = Date.now(), ttlMs = 10_000 } = {}) {
  if (!gatewayPendingBookInstance) return "off";
  if (gatewayPendingWordCache.word && now - gatewayPendingWordCache.at < ttlMs) return gatewayPendingWordCache.word;
  try {
    const raw = await gatewayPendingBookInstance.alarmStatus();
    const word = raw === "ok" && !gatewayNanopaymentsEnabled() ? "off" : raw;
    gatewayPendingWordCache = { at: now, word };
    return word;
  } catch { return "unknown"; }
}
export function gatewayPendingBookForOperator() { return gatewayPendingBookInstance; }
// The late-settlement book (src/late-settlements.js), built on first use.
let lateBook = null;
async function lateSettleBook() {
  if (lateBook) return lateBook;
  const { createLateSettleBook } = await import("./late-settlements.js");
  const { saleByTxFresh } = await import("./sales-ledger.js");
  const { txServedElsewhere } = await import("./settlement-claims.js");
  // Served after all: a sale recorded for the tx, or a request holding its
  // settlement claim. Checking also takes the claim, so nothing can serve
  // that tx after it is booked owed.
  lateBook = lateBook || createLateSettleBook({
    wasServed: async ({ tx, network, key }) =>
      !!(await saleByTxFresh(tx).catch(() => null)) || (await txServedElsewhere(network, tx, lateSettleHolder(key))),
  });
  return lateBook;
}
/** The late-settlement book for the operator route (built on first use). */
export async function lateSettleBookForOperator() { return lateSettleBook(); }
let lateReconcileStarted = false;
function startLateSettleReconcile() {
  if (lateReconcileStarted || process.env.X402_SYNC_ON_START === "false" || process.env.LATE_SETTLE_RECONCILE === "off") return;
  lateReconcileStarted = true;
  void (async () => {
    const { leased } = await import("./state-db.js");
    const { RECONCILE_LEASE_MS } = await import("./late-settlements.js");
    const tick = leased("late-settle-reconcile", { ttlMs: RECONCILE_LEASE_MS }, async () => {
      const b = await lateSettleBook();
      await b.ready;
      await b.refresh();
      // Run even with nothing open: a pass first lands what the journal holds
      // (a booking whose store write failed).
      const r = await b.reconcile();
      if (r.journaled) console.warn(`[late-settle] reconcile: ${r.journaled} journaled booking(s) landed in the store`);
      if (r.owed || r.reverted || r.notOurs || r.absent || r.served || r.unresolved || r.errors) console.warn(`[late-settle] reconcile: ${r.owed} booked owed, ${r.served} served after all, ${r.reverted} reverted, ${r.notOurs} without this transfer, ${r.absent} never mined, ${r.unresolved} unresolved, ${r.errors} errored, ${r.pending + r.unreadable} still open`);
      return r;
    });
    const ms = Number(process.env.LATE_SETTLE_RECONCILE_MS) > 0 ? Number(process.env.LATE_SETTLE_RECONCILE_MS) : 2 * 60_000;
    const t = setInterval(() => { tick().catch(() => {}); }, ms);
    if (typeof t.unref === "function") t.unref();
  })().catch((e) => console.warn(`[late-settle] reconcile did not start: ${String(e?.message || e).slice(0, 120)}`));
}
// Networks this server no longer offers (owner decision, 2026-12-14): an
// entry for one in PAYMENT_NETWORKS is dropped here and logged once as
// removed by code, so no 402 offers it whatever the variable lists. Their
// NETWORKS entries stay: a past sale on one is still read and refunded.
// Derived from src/rails.js RETIRED_RAILS, the one list of retired rails.
export const RETIRED_PAYMENT_NETWORKS = Object.freeze(Object.keys(NETWORKS).filter((n) => RETIRED_RAILS.some((r) => r.caip2 === NETWORKS[n])));
let warnedRetired = false;
export function enabledNetworks(network) {
  const requested = (process.env.PAYMENT_NETWORKS || network)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  // The primary network must be known — it carries the Bazaar resource and is
  // what the facilitator must settle — so a bad NETWORK is a hard error.
  if (!NETWORKS[network]) {
    throw new Error(`Unsupported primary network "${network}". Known: ${Object.keys(NETWORKS).join(", ")}`);
  }
  const retired = requested.filter((n) => RETIRED_PAYMENT_NETWORKS.includes(n) && n !== network);
  if (retired.length && !warnedRetired) {
    warnedRetired = true;
    console.warn(`PAYMENT_NETWORKS lists ${retired.join(", ")}: removed by code, not offered (no longer payment networks; delete them from the variable).`);
  }
  const names = [network, ...requested.filter((n) => n !== network && !RETIRED_PAYMENT_NETWORKS.includes(n))];
  // Arc's switch is the Circle key: set, it joins a multi-chain list without a
  // PAYMENT_NETWORKS edit; unset, Arc is not even configured (an explicit `arc`
  // entry is ignored), so /api/rails and the rail self-heal never count a rail
  // nobody can settle. A single-network server stays single-network.
  if (circleKeyConfigured()) {
    if (names.length > 1 && !names.includes("arc")) names.push("arc");
  } else if (names.includes("arc")) {
    if (!warnedArcWithoutKey) {
      warnedArcWithoutKey = true;
      console.warn("WARNING: PAYMENT_NETWORKS enables `arc` but CIRCLE_FACILITATOR_API_KEY is unset - Arc is not configured (other chains unaffected).");
    }
    for (let i = names.length - 1; i >= 0; i--) if (names[i] === "arc") names.splice(i, 1);
  }
  // Ink's switch is INK_FACILITATOR_URL: without a URL an `ink` entry is not
  // configured (other chains unaffected), so nothing counts a rail nobody
  // can settle. The primary network is never removed here.
  if (!INK_FACILITATOR_URLS.length && names.includes("ink") && network !== "ink") {
    if (!warnedInkWithoutUrl) {
      warnedInkWithoutUrl = true;
      console.warn("WARNING: PAYMENT_NETWORKS enables `ink` but INK_FACILITATOR_URL is unset - Ink is not configured (other chains unaffected). Set INK_FACILITATOR_URL to enable it.");
    }
    for (let i = names.length - 1; i >= 0; i--) if (names[i] === "ink") names.splice(i, 1);
  }
  // BNB Chain's switch is BNB_RAIL: on, it joins a multi-chain list; off, a
  // `bnb` entry is not configured. The primary network is never removed here.
  if (bnbRailEnabled()) {
    if (names.length > 1 && !names.includes("bnb")) names.push("bnb");
  } else {
    const why = bnbRailRefusal();
    if (!warnedBnbOff && (why !== "off" || names.includes("bnb"))) {
      warnedBnbOff = true;
      console.warn(`WARNING: BNB Chain is not configured (other chains unaffected): ${why === "off" ? "PAYMENT_NETWORKS enables `bnb` but BNB_RAIL is not on" : why}`);
    }
    if (network !== "bnb") for (let i = names.length - 1; i >= 0; i--) if (names[i] === "bnb") names.splice(i, 1);
  }
  const seen = new Set();
  const out = [];
  for (const n of names) {
    // An UNKNOWN extra network in PAYMENT_NETWORKS is skipped with a warning
    // rather than thrown — otherwise a typo, or adding a chain to the env var
    // before the code that knows it is the running build (e.g. `robinhood`
    // before chain 4663 shipped), would crash boot and take down ALL payments.
    // Degrade to the known networks instead; the missing one just isn't offered.
    if (!NETWORKS[n]) {
      console.warn(
        `Ignoring unknown PAYMENT_NETWORKS entry "${n}" - not offered. Known: ${Object.keys(NETWORKS).join(", ")}`
      );
      continue;
    }
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

// An identity-bound route derives the caller's namespace / usage identity from
// the SIGNED EVM authorization field (payerFromRequest), which is EVM-only by
// construction (EIP-3009 `authorization.from`). Non-EVM schemes (SVM/Stellar/
// AVM) don't sign an authorization.from, so a buyer who paid one of those rails
// would settle on-chain and THEN get an identity error — a charged failure
// (security audit A402-03). The wallet-scoped memory family and the
// wallet-keyed my-usage report are the only such routes. Marked centrally where
// the catalog is assembled; keyed here so code and tests share one definition.
// `attest` joined 2026-09-03: an attestation is written for the BUYER of a sale,
// so the handler must know who is paying, and only a signed EVM authorization
// tells it before settlement.
// `receipts` joined 2026-09-11: it returns the CALLER'S OWN settled payments,
// derived from the signed authorization and never from a parameter, so it can
// only be answered for a payer the server can verify. Without this a Solana or
// Stellar buyer would settle and then be refused - charged for nothing.
// `audit-report` joined 2026-11-18 on the same terms: the paying wallet's own
// history, signed receipts included (src/tools/audit-report-kit.js).
// `browser-session` joined 2026-11-29: a session belongs to the wallet that
// paid to open it, and only that signed payer may drive it.
export const isIdentityBoundRoute = (def) =>
  def?.category === "memory" || def?.slug === "my-usage" || def?.slug === "attest" || def?.slug === "receipts" || def?.slug === "feedback" || def?.slug === "audit-report" || def?.slug === "browser-session";

// Build the `accepts` list for one catalog item. EVM rails always apply. For an
// identity-bound route that is ALL it advertises, so a buyer can never settle on
// a rail whose identity the handler can't derive. EVERY other tool keeps all
// configured chains — restricting is scoped strictly to identity routes, so all
// rails keep selling the rest of the catalog. Behavior for non-identity items is
// byte-identical to the previous inline builder.
// The SOR external-router tiers. Their BASE leg is settled to the burner (the
// x402 spending wallet) instead of the treasury, so the external float pays
// itself: buyer -> burner -> external seller nets +fee, replacing a one-way
// drain that needed manual top-ups. Base only, because external settlement is
// Base-only (x402-buyer.js pins Base USDC); every other chain keeps the treasury
// payTo. Gated on a configured burner address (X402_UPSTREAM_BUYER_ADDRESS) so a
// clone without one falls back to the treasury, unchanged. A periodic
// burner->treasury sweep (scripts/sweep-burner.js) keeps the hot wallet bounded.
// EVERY tier must be here: a tier missing from this set settles its revenue
// to the treasury while its external spends drain the burner - the one-way
// leak this mechanism exists to close (the plus tier shipped without it for
// one commit on 2026-07-29; test-route-execute now locks the set against
// EXEC_TIERS so the next tier cannot repeat that).
// Router tiers only - the subset whose Algorand revenue is chain-matched to
// the AVM spending wallet (see avmPayToFor).
export const AVM_SELF_FUNDING_SLUGS = new Set(["route-execute", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro"]);
const AVM_UPSTREAM_BUYER_ADDRESS = (process.env.ALGORAND_UPSTREAM_BUYER_ADDRESS || "").trim();

export const SELF_FUNDING_SLUGS = new Set([
  "route-execute", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro",
]);
const UPSTREAM_BUYER_ADDRESS = (process.env.X402_UPSTREAM_BUYER_ADDRESS || "").trim();

// ---------------------------------------------------------------------------
// Per-chain price premiums (Phase B pricing engine, 2026-07-27)
// ---------------------------------------------------------------------------
// The operator's binding rule: anything settled through a fee-charging
// facilitator must be priced to cover the fee — structurally, not by memory.
// Each 402 accepts entry carries its own price, so a chain whose facilitator
// charges per settlement (e.g. Solvador as a PRIMARY) quotes tool price + premium
// while fee-free rails (CDP on Base) stay at list. Buyers on cheap rails never
// subsidise expensive ones, and the fee is visible in the quote.
//
// Config: NETWORK_PRICE_PREMIUMS="eip155:10=0.001,eip155:130=0.001" (USD per
// settlement, CAIP-2 keyed). Unset/empty = every accepts entry byte-identical
// to before, pinned by scripts/test-price-premium.js. Premiums only ever ADD:
// a negative or unparseable entry is refused LOUDLY at parse time rather than
// silently quoting below cost. Integer micro-dollar arithmetic — float math on
// money invents dust like $0.0020000000000000005.
export function parseNetworkPremiums(raw = process.env.NETWORK_PRICE_PREMIUMS || "") {
  const out = new Map();
  for (const pair of String(raw).split(",").map((x) => x.trim()).filter(Boolean)) {
    const eq = pair.indexOf("=");
    const net = eq > 0 ? pair.slice(0, eq).trim() : "";
    const usd = eq > 0 ? Number(pair.slice(eq + 1)) : NaN;
    if (!net || !Number.isFinite(usd) || usd < 0) {
      console.warn(`[payments] NETWORK_PRICE_PREMIUMS entry ignored (malformed or negative): "${pair}"`);
      continue;
    }
    out.set(net, Number(usdToBaseUnits(usd, 6))); // micro-dollars, scaled as a minted amount is
  }
  return out;
}
const NETWORK_PREMIUMS = parseNetworkPremiums();

/** The configured settlement premium per network, keyed by the network's
 *  public name ({ optimism: 0.001 }): every price quoted on that chain is the
 *  list (or per-request) price plus this, raised to the chain's floor. Read
 *  by the machine price surfaces (/api/pricing, openapi, llms.txt,
 *  payment.info) through src/public-networks.js, from the same map the
 *  accepts builder prices through, so a client budgeting from a surface
 *  meets the amount the 402 asks. `names` limits the answer to those network
 *  names (the offered ones); null means every configured premium. Empty when
 *  no premium is set. */
export function premiumUsdByNetworkName(premiums = parseNetworkPremiums(), names = null) {
  const out = {};
  for (const [name, caip2] of Object.entries(NETWORKS)) {
    if (names && !names.includes(name)) continue;
    const micro = premiums.get(caip2);
    if (micro > 0) out[name] = micro / 1e6;
  }
  return out;
}
/** The premiums as one clause for prose ("on Optimism every call quotes
 *  $0.001 above its list price, the settlement premium its 402 carries");
 *  "" when none is set. `names` as above. */
export function premiumClause(premiums = parseNetworkPremiums(), names = null) {
  const parts = Object.entries(premiumUsdByNetworkName(premiums, names)).map(([name, usd]) => {
    const rail = RAILS.find((r) => r.caip2 === NETWORKS[name]);
    return `on ${rail ? rail.name : name} every call quotes $${usd} above its list price (the settlement premium its 402 carries)`;
  });
  return parts.join("; ");
}

// Per-chain price floors (src/network-floors.js): on a chain whose settlement
// we may pay for ourselves the accept quotes at least the floor. Applied after
// the premium, so a premium still only ever adds.
const NETWORK_FLOORS = networkPriceFloors();
/** The price one network's accept quotes: list (or the request's quote) plus
 *  that network's premium, raised to its floor. The one funnel every accept,
 *  flat or metered, exact or upto, is priced through. */
export function priceForNetwork(price, network, premiums = NETWORK_PREMIUMS, floors = NETWORK_FLOORS) {
  return applyNetworkFloor(priceWithPremium(price, network, premiums), network, floors);
}

/** "$0.001" + premium micro-dollars -> "$0.002". Exact in integer micro-dollars.
 *  A price this parser cannot read is returned UNCHANGED (never a NaN quote). */
export function priceWithPremium(price, network, premiums = NETWORK_PREMIUMS) {
  const extra = premiums.get(network);
  if (!extra) return price;
  const m = /^\$(\d+(?:\.\d+)?)$/.exec(String(price));
  if (!m) return price;
  const micro = Number(usdToBaseUnits(m[1], 6)) + extra;
  return "$" + (micro / 1e6).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * The payTo a route's accept names on one network: the ONE place the payee is
 * decided, read by the 402 builder (acceptsForItem) and by the discovery
 * surfaces that publish it (the service manifest's payToByRoute), so the two
 * cannot disagree. `rails` carries the receiving wallets (walletAddress for
 * every EVM chain, solanaWallet, stellarWallet, algorandWallet) and, for
 * tests, upstreamBuyerAddress / avmUpstreamBuyerAddress overrides of the env.
 *
 * The router tiers settle their Base leg to the Base spending wallet and
 * their Algorand leg to the AVM spending wallet (see SELF_FUNDING_SLUGS and
 * AVM_SELF_FUNDING_SLUGS above); with those addresses unset every route
 * settles to the receiving wallet of its rail.
 */
export function payToForRoute(slug, caip2, rails = {}) {
  const net = String(caip2 || "");
  const burner = rails.upstreamBuyerAddress ?? UPSTREAM_BUYER_ADDRESS;
  const avmBuyer = rails.avmUpstreamBuyerAddress ?? AVM_UPSTREAM_BUYER_ADDRESS;
  if (net.startsWith("eip155:")) {
    return burner && net === "eip155:8453" && SELF_FUNDING_SLUGS.has(slug) ? burner : rails.walletAddress;
  }
  if (net.startsWith("solana:")) return rails.solanaWallet;
  if (net.startsWith("stellar:")) return rails.stellarWallet;
  // Chain-matched self-funding for Algorand (2026-07-29, same rule as Base):
  // an Algorand buyer's route-execute payment funds the AVM spending wallet
  // that buys from Algorand sellers to resell. ROUTER TIERS ONLY: a tool
  // whose upstream spend is pinned to Base must not route its Algorand
  // revenue to the AVM wallet, which would fund the wrong wallet.
  if (net.startsWith("algorand:")) return avmBuyer && AVM_SELF_FUNDING_SLUGS.has(slug) ? avmBuyer : rails.algorandWallet;
  return rails.walletAddress;
}

/**
 * The networks on which a route's 402 names a payee other than its rail's
 * receiving wallet, as { caip2: address }; empty for every route when the
 * spending-wallet addresses are unset. Read off the route's own accepts, so a
 * network the route does not offer is never listed.
 */
export function payToOverridesForItem(item, rails) {
  const out = {};
  for (const a of acceptsForItem(item, rails)) {
    const fallback = payToForRoute("", a.network, rails);
    if (a.payTo && a.payTo !== fallback && !out[a.network]) out[a.network] = a.payTo;
  }
  return out;
}

// The rails the paywall builds its accepts from, set by buildPaymentMiddleware
// (null before it runs and in FREE_MODE, where no route answers 402).
let liveRails = null;
export function paymentRailsLive() { return liveRails ? liveRails() : null; }



/**
 * Whether a route's 402 offers the `upto` accept: only where the amount
 * settled can be lower than the amount signed, so the ceiling buys the buyer
 * something. That is a route priced per request (`quote` or `tierQuote`), a
 * route that settles what its run spent (`chargesActualSpend`), a route whose
 * partial answer charges only the share read (the unread-share list,
 * src/tools/crawl-large-price.js), and a route whose handler names a lower
 * metered amount on an upto payment (`uptoSettles`: the /v1 chat wires, and
 * the media meter's routes while METERED_MEDIA is on, a function read per
 * build). A fixed-price route settles its price on upto exactly as on exact,
 * so its upto accept added nothing and is not offered.
 */
export function offersUpto(item) {
  if (!item || typeof item !== "object") return false;
  if (typeof item.quote === "function" || typeof item.tierQuote === "function") return true;
  if (item.chargesActualSpend === true) return true;
  if (isUnreadShareSlug(item.slug)) return true;
  const settles = item.uptoSettles;
  if (typeof settles === "function") { try { return settles() === true; } catch { return false; } }
  return settles === true;
}



/** Whether a route's 402 carries upto on the networks that offer it: what
 *  buildAcceptsForItem below keeps of offersUpto. An identity-bound route keeps
 *  exact only, and a route x402EvmOnly holds to EVM keeps upto only when it
 *  settles what its run spent (its upto accepts lead). /api/pricing marks the
 *  rows (`upto: true`); scripts/test-accepts-cap.js holds the mark to each
 *  route's live 402. */
export function routeOffersUpto(item) {
  if (!offersUpto(item) || item.identityBound) return false;
  return !x402EvmOnly(item) || item.chargesActualSpend === true;
}

export function acceptsForItem(item, rails) { return buildAcceptsForItem(item, rails, capAccepts); }

/** A route's accepts BEFORE the cap (MAX_ACCEPTS_PER_402): what the route
 *  announces. Read only to say what the cap removes (summarizeCapDrops); no
 *  402 is ever built from it. */
export function announcedAcceptsForItem(item, rails) { return buildAcceptsForItem(item, rails, (list) => list); }

function buildAcceptsForItem(item, rails, cap) {
  const { evmCaip2, svmCaip2, stellarCaip2, avmCaip2, solanaWallet, stellarWallet, algorandWallet } = rails;
  const payToFor = (caip2) => payToForRoute(item.slug, caip2, rails);
  // A tool with a `quote` (the metered gateway tier) is priced PER REQUEST:
  // @x402/core resolves a `price` function against the request context on
  // every call, including the paid retry, so the amount a buyer authorized is
  // re-derived from the body actually served. The quote is stashed on the
  // request so the upto meter can use it as the ceiling (gateway-meter.js).
  // A flat chat route's `tierQuote` rides the same path: it prices a body that
  // names another flat tier's model at that tier's price (price by model), and
  // the handler serves that tier only when the stash covers it.
  const quoteFn = typeof item.quote === "function" ? item.quote : typeof item.tierQuote === "function" ? item.tierQuote : null;
  // THE RETURNING-WALLET PRICE (src/returning-wallet.js; off unless its
  // switch is on). On an eligible flat route the x402 EVM `exact` accept is
  // priced per request: list, or the discount when the request's wallet hint
  // names a qualifying wallet the request proves it holds (its
  // X-Agent402-Wallet-Proof) and, on the paid request, the payment is signed
  // from that wallet. Decided once per request; every other accept stays a
  // fixed list price, and with the switch off every accept does.
  const loyal = !quoteFn && returningWalletEnabled() && returningWalletRouteRefusal(item) === null;
  // THE CHEAPER RETRY (src/cheaper-retry.js; off unless its switch is on). On
  // a listed fixed-price clip route the x402 EVM `exact` accept is priced per
  // request: list, or the retry price when the request carries a valid,
  // unused retry token for this route and this same served input and, on the
  // paid request, the payment is signed from the token's payer.
  const retryable = !quoteFn && cheaperRetryEnabled() && cheaperRetryRouteRefusal(item) === null;
  // A route that settles what its run spent (`chargesActualSpend`, with its
  // own `uptoQuote`: decide-execute) quotes two figures. Its upto accepts
  // carry the ceiling the buyer signs (uptoQuote) and every other accept the
  // fixed price (quote), so an exact payment is never priced at headroom it
  // may not spend. A request PAID on upto carries the ceiling as its one
  // quote, so the handler, the settlement override and the books all read
  // the amount that buyer signed.
  const uptoQuoteFn = quoteFn && typeof item.uptoQuote === "function" ? item.uptoQuote : null;
  const paidUpto = (req) => {
    if (!uptoQuoteFn || !req || typeof req !== "object") return false;
    if (typeof req.__paidOnUpto !== "boolean") {
      try { req.__paidOnUpto = paymentSchemeOf(req) === "upto"; } catch { req.__paidOnUpto = false; }
    }
    return req.__paidOnUpto;
  };
  // A BUYER'S OWN UPSTREAM KEY (src/upstream-key.js): on a route that takes
  // one, every accept is priced per request: the own-key price when the
  // request's key was applied, else whatever the accept would quote without
  // it. Resolved again on the paid request, so a payment at the own-key price
  // on a request without the key no longer matches and is answered 402.
  const ownKey = !quoteFn && upstreamKeyOffered(item);
  const priceOf = (caip2, opts = {}) => {
    const base = basePriceOf(caip2, opts);
    if (!ownKey) return base;
    return async (ctx) => {
      const fee = upstreamKeyQuoteOf(ctx?.adapter?.req, item);
      if (fee) return priceForNetwork(fee, caip2);
      return typeof base === "function" ? base(ctx) : base;
    };
  };
  const basePriceOf = (caip2, { exactEvm = false, upto = false } = {}) => {
    if (!quoteFn && !((loyal || retryable) && exactEvm)) return priceForNetwork(item.price, caip2);
    if (!quoteFn) return async (ctx) => {
      const listQuote = priceForNetwork(item.price, caip2);
      try {
        const req = ctx?.adapter?.req;
        if (retryable) {
          const r = req ? await cheaperRetryQuote(req, item, handlerInputOf(req, item)) : null;
          return r?.applied === true && typeof r.price === "string" ? priceForNetwork(r.price, caip2) : listQuote;
        }
        // The hint is read only once the request proves that wallet.
        await proveReturningWallet(req, item);
        const q = returningWalletQuote(req, item);
        if (q?.applied !== true || typeof q.price !== "string") return listQuote;
        // The chain's premium and floor apply to the discounted price as to
        // any other; a chain at its floor quotes the list amount, and the 402
        // says which chains did (returningWalletPrice.atListOn).
        const quote = priceForNetwork(q.price, caip2);
        noteReturningWalletAccept(req, caip2, quote !== listQuote);
        return quote;
      } catch { return listQuote; }
    };
    return async (ctx) => {
      let usd = null;
      try {
        const req = ctx?.adapter?.req;
        const onUpto = paidUpto(req);
        const ceiling = !!uptoQuoteFn && (upto || onUpto);
        const fn = ceiling ? uptoQuoteFn : quoteFn;
        const key = ceiling && !onUpto ? "__uptoQuoteUsd" : "__meteredQuoteUsd";
        // ONE quote per request: @x402/core resolves every option's price on
        // every request (13 rails on prod) and the Tempo/Stripe appenders ask
        // again on the 402, and each quote is a full tokenization of the body.
        // Every closure shares the request object, so the first one computes
        // and the rest read the stash (audit 2026-08-26: ~15x per POST before).
        if (req && Number.isFinite(req[key])) {
          usd = req[key];
        } else {
          // Price the object the handler will be SERVED (query merged, MCP
          // envelopes unwrapped), never the raw body: a body the quoter cannot
          // read must not quote the floor for a call that is then served.
          const body = req ? handlerInputOf(req, item) : (typeof ctx?.adapter?.getBody === "function" ? ctx.adapter.getBody() : null);
          usd = Number(fn(body && typeof body === "object" ? body : {}));
          if (req && Number.isFinite(usd)) req[key] = usd;
        }
      } catch { usd = null; }
      const price = Number.isFinite(usd) && usd > 0 ? "$" + usd.toFixed(6).replace(/0+$/, "").replace(/\.$/, "") : item.price;
      return priceForNetwork(price, caip2);
    };
  };
  // A tool may name the only networks it can serve (`onlyNetworks`): offering
  // a rail its handler cannot use would take a payment it then has to refuse.
  const allowed = Array.isArray(item.onlyNetworks) && item.onlyNetworks.length ? new Set(item.onlyNetworks) : null;
  const evm = evmCaip2.filter((caip2) => !allowed || allowed.has(caip2)).map((caip2) => ({ scheme: "exact", payTo: payToFor(caip2), price: priceOf(caip2, { exactEvm: true }), network: caip2 }));
  // `upto` rides ALONGSIDE `exact` on the gated networks, at the identical
  // price and payTo. The scheme is chosen per payment-option, not per
  // registration, so dual-advertising means emitting a second option - which is
  // what makes the upgrade additive: an exact-only buyer sees the entry it
  // always saw, at the amount it always saw, and negotiates unchanged.
  //
  // Offered only where the settled amount can be lower than the signed one
  // (offersUpto): on a fixed-price route the ceiling IS the price, so the
  // accept bought nothing and only lengthened the list past the validator's
  // cap (MAX_ACCEPTS_PER_402).
  const uptoNets = Array.isArray(rails.uptoCaip2) && offersUpto(item) ? rails.uptoCaip2 : [];
  const upto = uptoNets
    .filter((caip2) => evmCaip2.includes(caip2) && (!allowed || allowed.has(caip2)))
    .map((caip2) => ({ scheme: "upto", payTo: payToFor(caip2), price: priceOf(caip2, { upto: true }), network: caip2 }));
  // A route that settles only what its run spent (chargesActualSpend:
  // decide-execute) lists its upto accepts FIRST: a buyer that takes the
  // first accept it can sign signs the budget as a ceiling and is settled for
  // the spend, so no unspent remainder is left to repay. Its exact accepts
  // follow, so a buyer that cannot sign upto keeps the route.
  const uptoFirst = item.chargesActualSpend === true && !item.identityBound;
  // Identity-bound routes stay EVM-`exact` ONLY (security audit A402-03): the
  // handler derives the caller from the signed EIP-3009 authorization.from, and
  // upto's payload is Permit2-shaped (permit2Authorization.from), which
  // payerFromRequest deliberately does not read. Advertising upto here offers a
  // rail these routes structurally cannot serve - it fails closed at a 400 with
  // nobody charged, but a rail that cannot work should not be advertised.
  if (item.identityBound) return evm;
  // The Circle Gateway batched option (src/gateway-nanopayments.js): one more
  // `exact` accept on each network the boot offer kept it for, at the same
  // price and payTo as that network's plain accept, carrying the Gateway
  // domain in `extra` and a validity window of at least the kind's
  // minValiditySeconds. LAST in the list, after every rail: a stock client
  // that takes the first accept it can sign keeps taking the plain one, and a
  // Gateway-aware client picks this one by extra.name. Never on an
  // identity-bound route (above): those keep the plain EVM accept only.
  // Never on a route whose effect outlives the answer (defHasLastingEffect:
  // memory writers, attest, feedback, and every definition flagged
  // spendsOwnWallet or paysThirdPartySeller, such as the route-execute tiers,
  // seller-payability, the flight tools and decide-execute): a batched payment
  // Gateway leaves pending is answered 402 AFTER the handler ran (x402 runs
  // the handler before it settles), and its resend runs the handler again, so
  // the effect, or the outside purchase, would happen twice.
  const gatewayKinds = rails.gatewayKinds instanceof Map && !defHasLastingEffect(item) ? rails.gatewayKinds : null;
  const batched = gatewayKinds
    ? evmCaip2.filter((caip2) => gatewayKinds.has(caip2) && (!allowed || allowed.has(caip2)))
      .map((caip2) => ({ scheme: "exact", payTo: payToFor(caip2), price: priceOf(caip2), network: caip2, ...gatewayAcceptFields(gatewayKinds.get(caip2)) }))
    : [];
  // Long-running composites (research/dossier/fund/domain/token-risk: 2-4 min
  // handlers, settlement AFTER) stay EVM-`exact` ONLY: EIP-3009 validBefore is
  // sized by maxTimeoutSeconds (300s) and covers the run; the SVM challenge
  // embeds a recent blockhash (~60-90s), a default AVM txn is ~10 rounds
  // (~28s) and Tempo credentials are client-bounded - on those rails the work
  // is done, settlement fails, and the buyer is never charged. A rail that
  // structurally cannot settle these must not be advertised for them.
  // x402EvmOnly (src/rails.js) is this same rule, read by the docs surfaces.
  // The batched accept is an EVM exact authorization with a longer window, so
  // it stays on these routes.
  if (x402EvmOnly(item)) return cap(uptoFirst ? [...upto, ...evm, ...batched] : [...evm, ...batched]);
  // x402 `batch-settlement` (src/batch-settlement.js, off unless
  // X402_BATCH_SETTLEMENT_NETWORKS lists a network the boot gate kept): a
  // channel accept on each kept network, at the same price, to the treasury
  // payTo (the scheme's receiver). LAST, after every rail and the Gateway
  // batched accept, so a stock client keeps the accept it always took. Not on
  // a route whose effect outlives the answer (above: identity-bound and the
  // long-running reports already returned).
  const channelNets = Array.isArray(rails.batchCaip2) && rails.batchCaip2.length && !defHasLastingEffect(item) && rails.walletAddress
    ? rails.batchCaip2.filter((caip2) => evmCaip2.includes(caip2) && (!allowed || allowed.has(caip2)))
    : [];
  const channel = channelNets.map((caip2) => ({ scheme: "batch-settlement", payTo: rails.walletAddress, price: priceOf(caip2), network: caip2 }));
  // A repeat-use route (src/repeat-use-tools.js) lists its plain Base accept
  // first and its Solana accept second; every other accept follows in the
  // order below. Nothing is added or removed, and every other route's list
  // is the one this builder always made.
  const order = isRepeatUseSlug(item.slug) ? baseSolanaFirst : (list) => list;
  return order(cap([
    ...(uptoFirst ? [...upto, ...evm] : [...evm, ...upto]),
    ...(solanaWallet ? svmCaip2.map((caip2) => ({ scheme: "exact", payTo: payToFor(caip2), price: priceOf(caip2), network: caip2 })) : []),
    ...(stellarWallet ? stellarCaip2.map((caip2) => ({ scheme: "exact", payTo: payToFor(caip2), price: priceOf(caip2), network: caip2 })) : []),
    // The Algorand accept names the same four fields as the Solana and Stellar
    // ones and no `extra` of its own: the scheme's fields (the facilitator's
    // feePayer) are merged in downstream, and nothing else rides the offer.
    ...(algorandWallet ? avmCaip2.map((caip2) => ({ scheme: "exact", payTo: payToFor(caip2), price: priceOf(caip2), network: caip2 })) : []),
    ...batched,
    ...channel,
    // CASHCAT on Robinhood Chain (src/cashcat-accept.js, off unless its boot
    // gate turned it on): LAST of all, so every stock client and the refund
    // run's first-accept read keep the USDG accept. Priced from that accept's
    // own price on 4663; flat routes to the treasury only.
    ...cashcatAcceptsFor(item, evmCaip2, allowed, payToFor, priceOf, rails),
  ]));
}

/** The CASHCAT accept for a route, as a list (empty while it is off or the
 *  route is not eligible: cashcatOptionFor reads the switch). */
function cashcatAcceptsFor(item, evmCaip2, allowed, payToFor, priceOf, rails) {
  if (!evmCaip2.includes("eip155:4663") || (allowed && !allowed.has("eip155:4663"))) return [];
  const payTo = payToFor("eip155:4663");
  if (!rails.walletAddress || String(payTo).toLowerCase() !== String(rails.walletAddress).toLowerCase()) return [];
  const opt = cashcatOptionFor(item, { payTo, basePrice: priceOf("eip155:4663", { exactEvm: true }), lastingEffect: defHasLastingEffect(item) });
  return opt ? [opt] : [];
}

/** Leave the BNB Chain options out of a 402 built for a buyer package that
 *  cannot price them (src/bnb-buyer-versions.js). Installed once. */
const BNB_FILTER = Symbol("bnbOptionFilter");
function installBnbOptionFilter(ResourceServerClass) {
  const proto = ResourceServerClass.prototype;
  const orig = proto.buildPaymentRequirementsFromOptions;
  if (orig[BNB_FILTER]) return;
  const build = async function buildPaymentRequirementsFromOptions(options, context) {
    const drop = Array.isArray(options) && dropsBnbAccepts(context?.adapter?.req?.headers?.["user-agent"]);
    return orig.call(this, drop ? options.filter((o) => o?.network !== BNB_CAIP2) : options, context);
  };
  for (const sym of Object.getOwnPropertySymbols(orig)) build[sym] = orig[sym];
  build[BNB_FILTER] = true;
  proto.buildPaymentRequirementsFromOptions = build;
}

/**
 * Build the x402 v2 payment middleware: an "exact" USDC payment scheme,
 * paywalling the routes in `catalog`, with Bazaar discovery metadata so agents
 * can find the service. Accepts USDC on EVM chains and optionally Solana (the
 * agent picks the chain it holds funds on).
 */
/** Bazaar listing cap (Coinbase: 500 chars). Truncate at the last sentence
 *  end under the cap, else the last word; never a mid-word "...". */
export const BAZAAR_DESCRIPTION_MAX = 500;
// Byte budget for the typed output schema carried in the discovery extension.
// Sized against the measured challenge sizes: the widest routes sat near 10.7 KB
// of a 12 KB ceiling before this, so the schema must be small enough that no
// route crosses it. test-challenge-size.js is the enforcement.
export const BAZAAR_SCHEMA_MAX_BYTES = Number(process.env.BAZAAR_SCHEMA_MAX_BYTES) || 500;
// The input schema in the discovery extension is bounded the same way: a
// buyer's HTTP client has a fixed header budget (Node's fetch reads at most
// 16 KB of response headers), and the challenge shares it with
// every chain offer, the MPP challenge and the security headers. The full input
// schema with its descriptions is in /openapi.json.
export const BAZAAR_INPUT_SCHEMA_MAX_BYTES = Number(process.env.BAZAAR_INPUT_SCHEMA_MAX_BYTES) || 900;
// The discovery block as a whole (input example, output example, both
// schemas) has a budget too; past it the output example gives way to the
// truncation note first, then the output schema. A small example stays.
export const BAZAAR_DISCOVERY_MAX_BYTES = Number(process.env.BAZAAR_DISCOVERY_MAX_BYTES) || 2_000;
/** The whole discovery block under a byte budget. The output schema goes
 *  first (it is derived from the example, which stays readable), then the
 *  example gives way to the truncation note; a schema never outlives the
 *  example it was read from. A block inside the budget is returned as is. */
// The pointer that stands in for a sample output too large for the 402. It is
// recognized by its note, never by a "truncated" field alone: a tool's own
// sample output often carries one (a paged list), and that is not the pointer.
const EXAMPLE_POINTER_NOTE = "full example in /openapi.json";
export const examplePointer = () => ({ truncated: true, note: EXAMPLE_POINTER_NOTE });
export const isExamplePointer = (ex) => !!ex && typeof ex === "object" && ex.truncated === true && ex.note === EXAMPLE_POINTER_NOTE;
export function boundDiscoveryBlock(block, maxBytes = BAZAAR_DISCOVERY_MAX_BYTES) {
  if (!block || typeof block !== "object") return block;
  const bytes = (b) => JSON.stringify(b).length;
  if (bytes(block) <= maxBytes) return block;
  let out = { ...block };
  if (out.output?.schema) { const { schema: _dropped, ...rest } = out.output; out = { ...out, output: rest }; }
  // Long strings in the input example (an inline image, say) give way before
  // the sample output does: the challenge fit shortens them anyway once the
  // listing is over its budget (fitChallenge), so a sample output that fits
  // beside the shortened input is kept. /openapi.json keeps both whole.
  if (bytes(out) > maxBytes && out.input !== undefined && out.output?.example !== undefined && !isExamplePointer(out.output.example)) {
    const shortened = { ...out, input: shortExampleStrings(out.input) };
    if (bytes(shortened) <= maxBytes) return shortened;
  }
  if (bytes(out) > maxBytes && out.output?.example !== undefined && !isExamplePointer(out.output.example)) {
    out = { ...out, output: { ...out.output, example: examplePointer() } };
  }
  return out;
}

// A 402's headers must fit what a stock Node client reads: fetch refuses more
// than 16 KB of response headers, and the buyer then sees an error instead of
// the price. Every route carries the same payment offers and MPP challenge, so
// the part that varies by route (the discovery extension plus the listing
// description) has a byte budget. A route over it gives up the input side
// first: property descriptions cut short (INPUT_DESCRIPTION_SHORT), then
// dropped, then any detail past each property's name, type and bounds (enum,
// lengths, range, format), then the bounds (required stays), then long
// strings in the input example (an inline image, say). Only then, if still over, its description shortens and its
// sample output becomes a pointer: those are what a buyer reads to decide, so
// they go last. /openapi.json keeps every full version. A route under the budget keeps
// everything, and /openapi.json always carries the full versions.
// 1,900 keeps the heaviest measured routes near 15.7 KB in all while about 470
// of 596 keep their full sample output.
export const CHALLENGE_VARIABLE_MAX_BYTES = Number(process.env.CHALLENGE_VARIABLE_MAX_BYTES) || 1_900;
export const CHALLENGE_SHORT_DESCRIPTION_MAX = 300;
// One upto requirement as the 402 carries it (scheme, network, amount, asset,
// payTo, maxTimeoutSeconds and extra with the Permit2 method and facilitator
// address): 327 to 330 JSON bytes measured on Base and Arc, with its comma,
// rounded up (scripts/test-upto-gas-sponsoring.js reads the real ones).
export const UPTO_ACCEPT_JSON_BYTES = 340;
// One batch-settlement requirement as the 402 carries it (scheme, network,
// amount, asset, payTo, maxTimeoutSeconds and extra with the EIP-712 name and
// version, the receiver authorizer, the withdraw delay and the minimum deposit
// hint), with its comma, rounded up (scripts/test-batch-settlement.js reads
// the real one). Never charged to a listing, and never withheld for the
// listing's room either: every route the scheme applies to offers it, and the
// BNB and Gateway judgments below count its bytes first.
export const BATCH_ACCEPT_JSON_BYTES = 360;
/** An x402 extension declaration as a 402 carries it when only its `info`
 *  is read by anyone (builder-code, payment-identifier): the SDK helper's
 *  `info` with the smallest schema a strict client codec admits. A client
 *  codec that types `extensions` (mppx's x402 schema) requires a `schema`
 *  object on every extension and drops the whole map without one, the
 *  Bazaar listing with it, so the key stays. */
export const MINIMAL_EXTENSION_SCHEMA = Object.freeze({ type: "object" });
export function extensionInfoOnly(declaration) {
  return declaration && typeof declaration === "object" ? { info: declaration.info, schema: { ...MINIMAL_EXTENSION_SCHEMA } } : declaration;
}
/** The bytes a route's upto offer adds past what the per-route budget was
 *  set against: the fixed offer (every exact accept, and production's one
 *  upto network) is measured with test-challenge-size's total, so only an
 *  upto accept past the first and the gas sponsoring declaration are charged
 *  to the route's variable budget. Zero when neither is offered. */
export function uptoChallengeBytes(uptoAccepts, gasDeclarations = null) {
  const extra = Math.max(0, (Number(uptoAccepts) || 0) - 1) * UPTO_ACCEPT_JSON_BYTES;
  return extra + (gasDeclarations ? JSON.stringify(gasDeclarations).length : 0);
}
const LONG_EXAMPLE_STRING = 200;
// A shortened input string is a placeholder, not a value: a buyer or a sweep
// that replays the 402's example must take the full one from /openapi.json
// (scripts/lib/replayable-example.js), or the tool answers 400.
const SHORTENED_EXAMPLE_RE = /^<\d+ characters; the full example is in \/openapi\.json>$/;
export const isShortenedExampleString = (v) => typeof v === "string" && SHORTENED_EXAMPLE_RE.test(v);
function shortExampleStrings(v) {
  if (typeof v === "string") return v.length > LONG_EXAMPLE_STRING ? `<${v.length} characters; the full example is in /openapi.json>` : v;
  if (Array.isArray(v)) return v.map(shortExampleStrings);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shortExampleStrings(x)]));
  return v;
}
// The bounds a property keeps past its description: what a value must be to
// be taken (its length, its allowed values, its range, its format).
const INPUT_CONSTRAINT_KEYS = ["enum", "const", "maxLength", "minLength", "maximum", "minimum", "maxItems", "minItems", "format"];
function typesOnly(schema, { constraints = false } = {}) {
  if (!schema || typeof schema !== "object" || !schema.properties) return schema;
  const props = Object.fromEntries(Object.entries(schema.properties).map(([name, p]) => {
    if (!p || typeof p !== "object") return [name, {}];
    const kept = p.type ? { type: p.type } : {};
    if (constraints) for (const k of INPUT_CONSTRAINT_KEYS) if (p[k] !== undefined) kept[k] = p[k];
    return [name, kept];
  }));
  return { ...(schema.type ? { type: schema.type } : {}), properties: props, ...(Array.isArray(schema.required) && schema.required.length ? { required: schema.required } : {}) };
}
// A property description cut to its first INPUT_DESCRIPTION_SHORT characters,
// at a clause or word end: the field keeps a description at a fraction of the bytes.
export const INPUT_DESCRIPTION_SHORT = 64;
/** A property description cut short for the 402 listing (exported for tests). */
export function shortInputDescription(text) {
  const t = String(text);
  if (t.length <= INPUT_DESCRIPTION_SHORT) return t;
  const head = t.slice(0, INPUT_DESCRIPTION_SHORT + 1);
  const clause = Math.max(head.lastIndexOf(". "), head.lastIndexOf("; "), head.lastIndexOf(" ("), head.lastIndexOf(" - "), head.lastIndexOf(": "), head.lastIndexOf(", "));
  const word = head.lastIndexOf(" ");
  let cut = (clause >= 24 ? head.slice(0, clause) : word >= 24 ? head.slice(0, word) : head.slice(0, INPUT_DESCRIPTION_SHORT)).replace(/[\s,;:(-]+$/, "").trim();
  // An aside the cut left open is dropped whole.
  const open = cut.lastIndexOf("(");
  if (open > cut.lastIndexOf(")")) cut = cut.slice(0, open).replace(/[\s,;:-]+$/, "").trim();
  return cut || t.slice(0, INPUT_DESCRIPTION_SHORT);
}
function withShortPropertyDescriptions(schema) {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(withShortPropertyDescriptions);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "properties" && v && typeof v === "object") {
      out.properties = Object.fromEntries(Object.entries(v).map(([name, p]) => {
        if (!p || typeof p !== "object") return [name, p];
        const next = withShortPropertyDescriptions(p);
        if (typeof p.description === "string") next.description = shortInputDescription(p.description);
        return [name, next];
      }));
    } else out[k] = withShortPropertyDescriptions(v);
  }
  return out;
}
function withoutPropertyDescriptions(schema) {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(withoutPropertyDescriptions);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "properties" && v && typeof v === "object") {
      out.properties = Object.fromEntries(Object.entries(v).map(([name, p]) => {
        if (!p || typeof p !== "object") return [name, p];
        const { description: _d, ...rest } = p;
        return [name, withoutPropertyDescriptions(rest)];
      }));
    } else out[k] = withoutPropertyDescriptions(v);
  }
  return out;
}
/** A discovery block without the optional inputs its tool names in
 *  `listingOmitsInputs`: options the 402 has no room for (the image tiers'
 *  failover and format), kept in /openapi.json, the MCP listings and the tool
 *  page, which read the tool's full inputSchema. A required input is never
 *  left out, and a name the schema does not carry changes nothing. */
export function withoutListingOmittedInputs(discovery, omit) {
  const props = discovery?.inputSchema?.properties;
  if (!Array.isArray(omit) || !omit.length || !props || typeof props !== "object") return discovery;
  const required = new Set(Array.isArray(discovery.inputSchema.required) ? discovery.inputSchema.required : []);
  const drop = omit.filter((k) => typeof k === "string" && !required.has(k) && Object.hasOwn(props, k));
  if (!drop.length) return discovery;
  const kept = Object.fromEntries(Object.entries(props).filter(([k]) => !drop.includes(k)));
  return { ...discovery, inputSchema: { ...discovery.inputSchema, properties: kept } };
}
/** A discovery block whose sample output leaves out the fields its tool names
 *  in `listingOmitsOutputFields` (dotted paths, "activity24h.tradesPerTrader"):
 *  a field added to a route whose 402 has no room for it beside the listing
 *  text it already carried. /openapi.json, the MCP listings and the tool page
 *  read the tool's full example. A path the example does not carry changes
 *  nothing. */
export function withoutListingOmittedOutputFields(discovery, omit) {
  const ex = discovery?.output?.example;
  if (!Array.isArray(omit) || !omit.length || !ex || typeof ex !== "object" || Array.isArray(ex)) return discovery;
  const drop = (obj, parts) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || !Object.hasOwn(obj, parts[0])) return obj;
    if (parts.length === 1) { const { [parts[0]]: _gone, ...rest } = obj; return rest; }
    return { ...obj, [parts[0]]: drop(obj[parts[0]], parts.slice(1)) };
  };
  let out = ex;
  for (const p of omit) if (typeof p === "string" && p) out = drop(out, p.split("."));
  return out === ex ? discovery : { ...discovery, output: { ...discovery.output, example: out } };
}
/** A schema as JSON with every object's keys sorted and an empty `required`
 *  list left out, so two schemas that state the same thing compare equal. */
function canonicalJson(v) {
  return JSON.stringify(v, (k, x) => {
    if (k === "required" && Array.isArray(x) && !x.length) return undefined;
    return x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x;
  });
}
/** The input schema at each stage fitChallenge cuts it to, richest first, each
 *  stage made from the one before it as the cut makes it, with the name the
 *  cut records in `trimmed` (the first, the schema as listed, has none). */
function inputStagesOf(schema) {
  const stages = [{ name: null, schema }];
  const add = (name, next) => stages.push({ name, schema: next });
  add("input-descriptions-short", withShortPropertyDescriptions(schema));
  add("input-descriptions", withoutPropertyDescriptions(stages[1].schema));
  add("input-types-only", typesOnly(stages[2].schema, { constraints: true }));
  add("input-types-bare", typesOnly(stages[3].schema));
  return stages;
}
/** Fit one route's discovery block and listing description into the budget.
 *  `declare` turns a slim discovery block into the extension the 402 carries. */
/** `keepListing`: the route's description and sample output are part of what it
 *  sells (its 402 names prices, its example is the product), so only the input
 *  side may give way. The size guard still checks the route's real total. */
/** `descriptionFirst`: the listing description and the input's enums and
 *  bounds outrank the sample output, so past the input descriptions the
 *  output gives way to the pointer before either is cut (a model-backed route
 *  whose example is a long typed answer; /openapi.json keeps it whole). */
export function fitChallenge(slim, description, declare, max = CHALLENGE_VARIABLE_MAX_BYTES, { keepListing = false, descriptionFirst = false } = {}) {
  const size = (b, d) => JSON.stringify(b ? declare(b) : {}).length + String(d || "").length;
  let b = slim, d = description;
  const trimmed = [];
  const toPointer = () => {
    if (b?.output && b.output.example !== undefined && !isExamplePointer(b.output.example) && size(b, d) > max) {
      const { schema: _schema, ...rest } = b.output;
      b = { ...b, output: { ...rest, example: examplePointer() } };
      trimmed.push("output-example");
    }
  };
  if (b?.inputSchema && size(b, d) > max) {
    const short = withShortPropertyDescriptions(b.inputSchema);
    if (JSON.stringify(short) !== JSON.stringify(b.inputSchema)) { b = { ...b, inputSchema: short }; trimmed.push("input-descriptions-short"); }
  }
  if (b?.inputSchema && size(b, d) > max) { b = { ...b, inputSchema: withoutPropertyDescriptions(b.inputSchema) }; trimmed.push("input-descriptions"); }
  if (descriptionFirst && !keepListing) toPointer();
  if (b?.inputSchema && size(b, d) > max) { b = { ...b, inputSchema: typesOnly(b.inputSchema, { constraints: true }) }; trimmed.push("input-types-only"); }
  if (b?.inputSchema && size(b, d) > max) {
    const bare = typesOnly(b.inputSchema);
    if (JSON.stringify(bare) !== JSON.stringify(b.inputSchema)) { b = { ...b, inputSchema: bare }; trimmed.push("input-types-bare"); }
  }
  if (b?.input !== undefined && size(b, d) > max) {
    const input = shortExampleStrings(b.input);
    if (JSON.stringify(input) !== JSON.stringify(b.input)) { b = { ...b, input }; trimmed.push("input-example-strings"); }
  }
  if (keepListing) return { slim: b, description: d, trimmed, bytes: size(b, d) };
  if (d && d.length > CHALLENGE_SHORT_DESCRIPTION_MAX && size(b, d) > max) { d = bazaarCapDescription(d, CHALLENGE_SHORT_DESCRIPTION_MAX); trimmed.push("description"); }
  // A listing that ends with an attribution (src/data-attribution.js) pays for
  // it from the text before it, not from the sample output: the lead is cut
  // further, never under ATTRIBUTION_MIN_LEAD, when that alone fits the budget.
  const tail = d && size(b, d) > max ? attributionTailOf(d) : null;
  if (tail) {
    const fit = d.length - (size(b, d) - max);
    if (fit >= tail.length + 1 + ATTRIBUTION_MIN_LEAD) { d = bazaarCapDescription(d, fit); trimmed.push("description-lead"); }
  }
  toPointer();
  // The input cuts above were made to room the sample output held. Once it is
  // the pointer that room is back, so the listing is fitted again from the
  // route's full input and description with the pointer in place: the input
  // gives way only as far as the pointer still needs (as for a sample that
  // was over the size cap from the start), never further.
  if (trimmed.includes("output-example") && slim?.output && !isExamplePointer(slim.output.example)) {
    const again = fitChallenge({ ...slim, output: b.output }, description, declare, max, { keepListing, descriptionFirst });
    return { ...again, trimmed: [...again.trimmed, "output-example"] };
  }
  // The cuts above are made before the sample output gives way, and the fixed
  // cut to CHALLENGE_SHORT_DESCRIPTION_MAX can take far more than the overage:
  // a cut description takes back, from its full text, all the room the
  // listing has left once every other step is done.
  if (d && description && d !== description) {
    const room = max - size(b, "");
    if (room > d.length) {
      const regrown = bazaarCapDescription(description, Math.min(room, BAZAAR_DESCRIPTION_MAX));
      if (regrown.length > d.length && size(b, regrown) <= max) d = regrown;
    }
    // The input side gave way before the description was cut, and the cut can
    // free more room than the input needed: with the description as it now
    // stands (never shortened again here), the input takes back the richest
    // of its earlier stages that still fits, then its example strings, so a
    // listing only ever regains detail and stays inside the budget.
    if (slim?.inputSchema && b?.inputSchema !== slim.inputSchema) {
      const stages = inputStagesOf(slim.inputSchema);
      // Compared as they state things: a cut that only reordered keys or left
      // out an empty required list gave nothing up, so it is never "restored".
      const same = (x, y) => canonicalJson(x) === canonicalJson(y);
      const at = stages.findIndex((s) => same(s.schema, b.inputSchema));
      for (let i = 0; i < (at < 0 ? 0 : at); i++) {
        const tryB = { ...b, inputSchema: stages[i].schema };
        if (same(stages[i].schema, b.inputSchema) || size(tryB, d) > max) continue;
        b = tryB;
        const undone = new Set(stages.slice(i + 1).map((s) => s.name));
        for (let k = trimmed.length - 1; k >= 0; k--) if (undone.has(trimmed[k])) trimmed.splice(k, 1);
        break;
      }
    }
    if (slim && slim.input !== undefined && b?.input !== slim.input && trimmed.includes("input-example-strings") && size({ ...b, input: slim.input }, d) <= max) {
      b = { ...b, input: slim.input };
      trimmed.splice(trimmed.indexOf("input-example-strings"), 1);
    }
  }
  return { slim: b, description: d, trimmed, bytes: size(b, d) };
}

// The x402 serviceName of a tool. Printable ASCII only, then
// SERVICE_NAME_MAX characters - both are ResourceInfoSchema's rules
// (@x402/core), and the contract sweep fails the build on either. A tool named
// "EDGAR company lookup (ticker -> CIK)" carried a real arrow character and
// was rejected as Invalid rather than as too long, which is why this
// normalizes before it truncates. A cut name ends on a whole clause: the word
// boundary first, then an aside the cut left open ("metered (pay") is dropped
// whole, then a dangling separator or connective, and a cut inside a clause
// backs off to its last connective ("guard with signed" -> "guard"), so
// "Chat completions: metered (pay what the call costs)" reads
// "Chat completions: metered".
export const SERVICE_NAME_MAX = 32;
const cleanServiceName = (raw) => String(raw ?? "").replace(/[\u2192\u2794\u27a1]/g, "->").replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();
export function x402ServiceName(raw) {
  const clean = cleanServiceName(raw);
  if (!clean) return "Agent402.tools";
  if (clean.length <= SERVICE_NAME_MAX) return clean;
  const hard = clean.slice(0, SERVICE_NAME_MAX);
  // A cut that lands on a word end keeps that word; otherwise the partial word goes.
  let cut = /\s/.test(clean[SERVICE_NAME_MAX]) ? hard.trim() : hard.replace(/\s+\S*$/, "").trim();
  // Drop each bracket the cut left open, with what follows it.
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
    for (;;) {
      let depth = 0, lastOpen = -1;
      for (let k = 0; k < cut.length; k++) {
        if (cut[k] === open) { if (depth === 0) lastOpen = k; depth++; }
        else if (cut[k] === close && depth > 0) depth--;
      }
      if (depth === 0) break;
      cut = cut.slice(0, lastOpen).trim();
    }
  }
  const tidy = (t) => t.replace(/[\s\-,:;/&+|.]+$/, "").replace(/\s+(and|or|of|for|to|the|a|an|with|by|in|on)$/i, "").trim();
  cut = tidy(cut);
  // A cut that did not land on a clause end ("guard with signed") backs off
  // to the last connective, when what is left still names the tool.
  const next = clean.slice(cut.length).trimStart();
  if (cut && !/^[(\-,:;/+[{]/.test(next)) {
    // A qualifier the cut entered after a comma ("LinkedIn article, ready" of
    // "..., ready to publish") is dropped back to the comma. A list the cut
    // entered ("dossier, insider flow and institutional holders") is never
    // cut to its first item, which would read as the whole product: it keeps
    // the whole items that fit when that is two or more, else the label
    // before a colon ("Ticker pack"), else the word cut stands. Otherwise
    // the cut backs off to its last connective.
    const comma = cut.lastIndexOf(",");
    const m = /^(.*\S)\s+(?:with|for|on|of|to|in|by)\s/i.exec(cut);
    if (comma > 0 && !/[(\[{]/.test(cut.slice(comma))) {
      const bracket = clean.search(/[([{]/);
      const lead = bracket > 0 ? clean.slice(0, bracket).trim() : clean;
      const colon = lead.lastIndexOf(":", comma);
      const listStart = colon >= 0 ? colon + 1 : 0;
      const isList = comma < lead.length && /,|\s(?:and|or|&)\s/i.test(lead.slice(comma + 1));
      if (!isList) cut = tidy(cut.slice(0, comma));
      else {
        const items = lead.slice(listStart).split(/,\s*|\s+(?:and|or|&)\s+/i).map((s) => s.trim()).filter(Boolean);
        const head = lead.slice(0, listStart);
        let kept = 0;
        while (kept < items.length && `${head}${head ? " " : ""}${items.slice(0, kept + 1).join(", ")}`.trim().length <= SERVICE_NAME_MAX) kept++;
        if (kept >= 2) cut = `${head}${head ? " " : ""}${items.slice(0, kept).join(", ")}`.trim();
        else if (colon > 0) cut = tidy(lead.slice(0, colon));
      }
    }
    else if (m && m[1].length >= 16 && !/[(\[{]/.test(cut.slice(m[1].length))) cut = tidy(m[1]);
  }
  return cut || hard.trim();
}

/**
 * serviceNames for a whole catalog: raw name -> serviceName. Each name is cut
 * by x402ServiceName. When names that differ cut to one serviceName, the
 * group is settled in this order, so only a name that still collides is tagged:
 *   1. a name that fits whole keeps it (it is the tool's own name);
 *   2. a name whose own words beyond the shared cut carry a word no sibling
 *      has ("Company due-diligence dossier - MAX") is tagged with that word;
 *   3. if then one name is left on the shared cut and no whole name holds it,
 *      it keeps the cut untagged; two or more left are each tagged from the
 *      aside that tells them apart ("Gemini generateContent (nano tier)").
 * A tag is words of the tool's own name: a word no sibling carries, alone
 * only when it ends its phrase or is a lowercase word followed only by words
 * every sibling shares ("nano" of "nano tier"); otherwise the run from it to
 * the phrase's end, so a capitalized modifier (a vendor) never leaves the
 * noun it modifies ("OpenAI transcription wire" never tags as "OpenAI"). A
 * hyphenated word is never split. The cut gives up words from its end until
 * the tag fits, keeping two when it can and never fewer than one, and a
 * candidate that equals another listing's serviceName is passed over.
 */
export function x402ServiceNames(rawNames) {
  const out = new Map();
  const raws = [...new Set((rawNames || []).filter((n) => typeof n === "string" && n.trim()))];
  const groups = new Map();
  for (const raw of raws) {
    const sn = x402ServiceName(raw);
    out.set(raw, sn);
    if (!groups.has(sn)) groups.set(sn, []);
    groups.get(sn).push(raw);
  }
  const wordsOf = (t) => t.replace(/[()[\]{},;:+]/g, " ").split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w));
  // Phrases of a name beyond the shared cut: the lead's remaining words, then
  // each comma-, semicolon- or plus-separated part of every aside.
  const phrasesOf = (clean, baseWords) => {
    const paren = clean.search(/[([{]/);
    const lead = paren > 0 ? clean.slice(0, paren) : clean;
    const leadWords = wordsOf(lead);
    let i = 0;
    while (i < baseWords.length && i < leadWords.length && leadWords[i].toLowerCase() === baseWords[i].toLowerCase().replace(/[^A-Za-z0-9]+$/, "")) i++;
    const leadRest = leadWords.slice(i);
    const asides = paren > 0 ? clean.slice(paren).split(/[()[\]{},;+]/).map(wordsOf).filter((p) => p.length) : [];
    return { lead: leadRest.length ? [leadRest] : [], asides };
  };
  const taken = new Set(out.values());
  const fit = (base, tag, avoid) => {
    let words = base.split(" ");
    for (const min of [2, 1]) {
      let w = words;
      for (;;) {
        const name = `${w.join(" ").replace(/[\s\-,:;/&+|.]+$/, "")} ${tag}`;
        if (name.length <= SERVICE_NAME_MAX && !avoid.has(name)) return name;
        if (w.length <= min) break;
        w = w.slice(0, -1);
      }
    }
    return null;
  };
  for (const [base, members] of groups) {
    const cleans = new Map(members.map((r) => [r, cleanServiceName(r)]));
    if (new Set(cleans.values()).size < 2) continue;
    const baseWords = base.split(" ");
    const lower = (r) => new Set(wordsOf(cleans.get(r)).map((w) => w.toLowerCase()));
    const tagsFor = (raw, which) => {
      const others = members.filter((r) => cleans.get(r) !== cleans.get(raw)).map(lower);
      const unique = (w) => others.every((o) => !o.has(w.toLowerCase()));
      const shared = (w) => others.every((o) => o.has(w.toLowerCase()));
      const ph = phrasesOf(cleans.get(raw), baseWords);
      const tags = [];
      for (const p of ph[which]) {
        p.forEach((w, i) => {
          if (!unique(w)) return;
          const rest = p.slice(i + 1);
          if (rest.length === 0 || (!/[A-Z]/.test(w) && rest.every(shared))) tags.push(w);
          if (rest.length) tags.push(p.slice(i).join(" "));
        });
      }
      return tags;
    };
    const tagWith = (raw, tags) => {
      for (const t of tags) {
        const name = fit(base, t, taken);
        if (name) { out.set(raw, name); taken.add(name); return true; }
      }
      return false;
    };
    const whole = members.filter((r) => cleans.get(r) === base);
    let left = members.filter((r) => cleans.get(r) !== base);
    left = left.filter((r) => !tagWith(r, tagsFor(r, "lead")));
    if (left.length === 1 && whole.length === 0) continue;
    for (const r of left) tagWith(r, [...tagsFor(r, "asides"), ...tagsFor(r, "lead")]);
  }
  return out;
}

/**
 * The serviceName of each catalog item, as the payment middleware lists it:
 * the whole catalog's names settled once (x402ServiceNames), the host name
 * for an item with no name, and a slug's Bazaar title (BAZAAR_SERVICE_NAMES)
 * over either. Settling still reads every catalog name, so a sibling of a
 * retitled tool keeps the serviceName it had.
 */
export function catalogServiceNameFor(catalog) {
  const catalogServiceNames = x402ServiceNames(Object.values(catalog || {}).map((i) => i?.name));
  return (item) =>
    (typeof item?.slug === "string" && Object.hasOwn(BAZAAR_SERVICE_NAMES, item.slug))
      ? BAZAAR_SERVICE_NAMES[item.slug]
      : (typeof item?.name === "string" && item.name.trim())
        ? (catalogServiceNames.get(item.name) ?? x402ServiceName(item.name))
        : "Agent402.tools";
}

// A query-parameter hint ("?bytes=1..1024", " (?ext=png)") in catalog text.
const QUERY_HINT = /\s\??\(?\?[a-zA-Z_][a-zA-Z0-9_]*=/;
// The hint alone: a leading \s* would rescan every whitespace run from each
// of its positions (quadratic), so the space before a hint is trimmed from the
// text before it instead (stripParenHints).
const PAREN_QUERY_HINT = /\(\?[a-zA-Z_]\w*=[^()]*\)/g;
const SENTENCE_BREAK = /(?<=[.!?])(?<!\b(?:e\.g|i\.e|St|Mt|Dr|Mr|Ms|vs)\.)\s+/;
// Trailing punctuation and a trailing lead-in word, trimmed by scanning from
// the end: an end-anchored regex with a leading run (/[,;:]+$/, /\s+word$/)
// restarts at every position of a long run, which is quadratic.
const HINT_HEAD_PUNCT = new Set([",", ";", ":", "-", "("]);
const HINT_LEAD_WORDS = ["via", "with", "using", "by", "pass", "passing", "set", "use", "e.g."];
const trimPunctEnd = (h) => {
  let end = h.length;
  while (end > 0 && HINT_HEAD_PUNCT.has(h[end - 1])) end--;
  return h.slice(0, end);
};
const trimLeadWord = (h) => {
  const low = h.toLowerCase();
  for (const w of HINT_LEAD_WORDS) {
    const at = low.length - w.length;
    if (at > 0 && low.endsWith(w) && /\s/.test(h[at - 1])) return h.slice(0, at).trimEnd();
  }
  return h;
};
const trimHintHead = (head) => {
  let h = trimPunctEnd(trimLeadWord(trimPunctEnd(head).trim())).trim();
  // "..., default on; add" keeps the clause before the one that held the hint.
  const semi = h.lastIndexOf(";");
  if (semi >= 12) h = h.slice(0, semi).trim();
  return /[.!?)]$/.test(h) ? h : `${h}.`;
};
/** Catalog text without its query-parameter hints, sentence by sentence: a
 *  hint in parentheses goes on its own, a sentence that opens with a hint (or
 *  introduces one with a colon) goes whole, a hint later in a sentence ends
 *  that sentence, and every sentence without a hint is kept. */
function stripParenHints(s) {
  let out = "", last = 0;
  for (const m of s.matchAll(PAREN_QUERY_HINT)) {
    out += s.slice(last, m.index).trimEnd();
    last = m.index + m[0].length;
  }
  return last ? out + s.slice(last) : s;
}
function dropQueryHints(s) {
  const text = stripParenHints(s);
  if (!QUERY_HINT.test(` ${text}`)) return text;
  const kept = [];
  for (const sentence of text.split(SENTENCE_BREAK)) {
    const at = ` ${sentence}`.search(QUERY_HINT);
    if (at < 0) { kept.push(sentence); continue; }
    const head = sentence.slice(0, at).trim();
    if (at < 12 || /:$/.test(head)) continue;
    kept.push(trimHintHead(head));
  }
  return kept.join(" ").trim();
}

// The least room a kept attribution sentence leaves for the text before it;
// a run of sentences too long for that (a credit that carries a required
// disclaimer) keeps itself whole over any lead of ATTRIBUTION_SHORT_LEAD or more.
const ATTRIBUTION_MIN_LEAD = 80;
const ATTRIBUTION_SHORT_LEAD = 12;
export function bazaarCapDescription(s, max = BAZAAR_DESCRIPTION_MAX) {
  if (!s) return s;
  // A catalog description often carries query-parameter hints ("?bytes=1..1024
  // returns hex; or ?min=&max= ..."), which are right for /api/find and read as
  // a fragment on a Bazaar card (measured 2026-09-22). Drop the hints here
  // only and keep the sentences around them; the catalog text is untouched.
  s = dropQueryHints(s) || s;
  if (s.length <= max) return s;
  // A description that ends with a data source's attribution sentence keeps
  // it whole (a run of them, for a skill pack that serves several sources):
  // the cut shortens the text before it (src/data-attribution.js).
  const tail = attributionTailOf(s);
  if (tail && s.length > tail.length) {
    const room = max - tail.length - 1;
    const lead = s.slice(0, s.length - tail.length).trim();
    if (room >= ATTRIBUTION_MIN_LEAD || (room >= ATTRIBUTION_SHORT_LEAD && tail.length + 1 + ATTRIBUTION_MIN_LEAD > max)) return `${bazaarCapDescription(lead, room)} ${tail}`;
  }
  const head = s.slice(0, max);
  // An abbreviation ("e.g. ", "i.e. ") is not a sentence end.
  const masked = head.replace(/\b(e\.g|i\.e|etc|vs)\. /gi, (m) => m.replace(/\. $/, "_ "));
  const sentenceEnd = Math.max(masked.lastIndexOf(". "), masked.lastIndexOf("! "), masked.lastIndexOf("? "), masked.endsWith(".") ? masked.length - 1 : -1);
  // A cut inside a bracket leaves it open ("runs 3 tools (a, b."): end before it.
  const closeBracket = (t) => { const open = t.lastIndexOf("("); return open > 0 && open > t.lastIndexOf(")") ? t.slice(0, open).trim().replace(/[,;:\-]+$/, "") : t; };
  if (sentenceEnd >= Math.floor(max * 0.5)) {
    const sentence = head.slice(0, sentenceEnd + 1).trim();
    const closed = closeBracket(sentence);
    if (closed === sentence) return sentence;
    if (closed.length >= Math.floor(max * 0.5)) return closed.replace(/[.!?]?$/, ".");
  }
  const wordEnd = head.lastIndexOf(" ");
  let cut = closeBracket((wordEnd > 0 ? head.slice(0, wordEnd) : head).trim()).replace(/[,;:\-]+$/, "");
  // A cut that ends on a joining word ("dates, or", "price and") leaves a
  // dangling clause: drop the joiner and the comma before it.
  for (let i = 0; i < 3 && /\s(and|or|with|of|the|a|an|to|for|in|by|from|as|plus|because|any|its|their|that|which|when|where|whose|each|every|than|via|per|at|on|into)$/i.test(cut); i++) cut = cut.replace(/\s+\S+$/, "").replace(/[,;:\-]+$/, "").trim();
  return cut + ".";
}

// The listing icon: the 512px PNG mark (server.js), on a path whose extension
// names a format the Bazaar accepts (PNG, JPG, WebP, GIF; never SVG).
export const BAZAAR_ICON_PATH = "/favicon.png";
export const TAG_FILLER = Object.freeze(["agents", "x402", "tools"]);
const tagWords = (t) => String(t ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** True when `slug` holds one of `tags` as whole words ("skill-fixed-income-desk"
 *  holds "fixed-income-desk", "price-coingecko" holds "price"): such a slug
 *  repeats a tag the listing already carries. */
export function slugRepeatsTag(slug, tags) {
  const own = tagWords(slug).join("-");
  if (!own) return false;
  return (tags ?? []).some((t) => { const w = tagWords(t).join("-"); return w && w !== own && `-${own}-`.includes(`-${w}-`); });
}
/** A listing's tags (at most five, the protocol's own sanitizer): the
 *  category, the tool's own tags, then its slug unless it only repeats one
 *  of those, and the generic fillers only when those run out. */
export function bazaarTagsFor(item) {
  const lead = (typeof item?.slug === "string" && Object.hasOwn(BAZAAR_TAG_LEADS, item.slug)) ? BAZAAR_TAG_LEADS[item.slug] : [];
  const named = [item?.category, ...lead, ...(item?.tags ?? [])].filter(Boolean);
  const slug = item?.slug && !slugRepeatsTag(item.slug, named) ? [item.slug] : [];
  return sanitizeTags([...named, ...slug, ...TAG_FILLER]);
}

/** Purpose-written Bazaar copy for the flagship routes: WHAT it returns and
 *  WHEN an agent should pick it, in <= 500 chars, no internal cross-references
 *  to tools the Bazaar reader cannot see. Bazaar ranking weighs description
 *  completeness alongside usage; the catalog description (llms.txt, MCP,
 *  /api/find) is untouched. scripts/test-bazaar-descriptions.js pins every
 *  key to a real slug and the cap. */
export const BAZAAR_DESCRIPTIONS = Object.freeze({
  // Short so the 402 keeps the sample output (with its unavailable list) and the
  // input field descriptions inside the byte budget.
  "github-repo": "A GitHub repo's default branch, last commit, license, keywords and version (Software Heritage). Use it to vet a dependency.",
  // The catalog text's lead is cut to fit the four-source data credit, which
  // left the listing without the score and the ranking it sells.
  "weather-risk-brief": `Ranked 7-day weather risk for up to 50 sites in one call: each site gets a 0-100 risk score from frost, heat, gust, heavy rain, snow and air-quality checks. Use it to triage many sites at once. ${ATTRIBUTIONS["open-meteo-copernicus-geonames"]}`,
  // 2026-09-22: the slugs buyers pay for most had catalog fallbacks; these
  // say what comes back and when to pick the tool.
  "crypto-price": `Checked live price for one or many coins in any quote currency: the last price with its age and a staleness flag, the gap to a second source in USD with an agree, drift or diverge word, and the 24h move, turnover and size as bands, answered in under a second. Use it when an agent needs a current crypto price it can trust to size, compare or display, or a cheap read to poll on a schedule. ${COINGECKO_ATTRIBUTION}`,
  "bestsellers": "What agents actually pay for across a 500+ tool x402 catalog: the tools ranked by settled calls or distinct buyers over a window you choose, with each one's trend, read from the seller's own sales ledger rather than the chain. Use it when an agent is deciding what to build, what to buy, or what paying demand on x402 looks like this week.",
  "demand-radar": "What agents keep asking for that nobody serves yet: aggregated, qualified demand clusters from a live agent-demand board, with caller counts and how long each need has persisted. Use it when a seller or an agent is choosing what to build next and wants unmet demand with evidence instead of guesses.",
  "stock-quote": "End-of-day US equity quote from a licensed feed: last close, day range, consolidated volume, previous close and the change between them, from the consolidated end-of-day summary across all US exchanges and ATSs. Use it when an agent needs a current price for a US stock without an exchange account; indices, FX and crypto are not covered here.",
  "random": "Cryptographically secure randomness: N random bytes as hex, a uniform integer in a range, or a batch of up to 100 values in one call. Use it when an agent needs unpredictable values for nonces, sampling, shuffles or test data and cannot trust its own generator.",
  "block-number": "The latest block number on Ethereum, Base, Polygon, Arbitrum One or OP Mainnet from keyless public nodes with fallback. Use it as the cheapest possible on-chain read: a liveness check for a chain, a timestamp anchor for a query, or the first paid call to prove an x402 client works end to end.",
  "uuid": "UUIDs on demand: version 4 (random) or version 7 (time-ordered, sortable), up to 100 per call. Use it when an agent needs identifiers for records, requests or files, or a sub-cent call to test an x402 client end to end before buying anything larger.",
  "v1-chat": "AI chat completions (LLM inference) in the OpenAI format, paid per call in USDC: point any OpenAI SDK at this base URL and send a normal chat request, with the model chosen from a curated list and streaming supported. Use it when an agent needs a model answer without an API key or an account, one call at a time, with a receipt for each.",
  "v1-images-pro": "Image from text at higher fidelity, on the OpenAI images wire: a text prompt in, one 1024x1024 image out as inline base64, served by a pro-grade diffusion model in about ten seconds. Use it when an agent needs a finished picture for a page, a post or a product and quality matters more than the cheapest draft.",
  // 2026-09-22: the metered wires. The feed shows the last buyer's quote as
  // if it were a fixed price, so the copy states the rule.
  "v1-chat-metered": "LLM chat completions, OpenAI-compatible, priced from the request: the 402 quotes this exact body, from $0.001, and a buyer on the upto scheme settles the tokens it used under that quote. Use it when an agent sends large or variable prompts and wants to pay for what it sends, rather than a flat tier.",
  "v1-chat-metered-messages": "AI chat on the Anthropic Messages wire, priced from the request itself: the 402 quotes this exact body, from $0.001, with upto buyers settling actual usage plus the per-request fixed part the quote carries. Use it when an agent built on the Anthropic SDK, or Claude Code, needs any supported model paid per call with no account.",
  "v1-chat-metered-responses": "The OpenAI Responses wire priced from the request itself: each 402 quotes this exact body, from $0.001, and upto buyers settle actual usage plus the per-request fixed part the quote carries. Use it when an agent built on the Responses API or the OpenAI Agents SDK wants per-call payment sized to what it sends.",
  "v1-chat-metered-gemini": "Google's generateContent wire priced from the request itself: the 402 quotes this exact body, from $0.001, with upto buyers settling actual usage plus the per-request fixed part the quote carries. Use it when an agent built on the Gemini SDK needs a supported model paid per call without an API key.",
  "x402-trending": "Momentum across x402 sellers: which sellers are gaining settlements and buyers hour over hour on Base, graded for wash-trade resistance from the on-chain leaderboard. Use it when an agent is routing spend, researching the ecosystem, or deciding which sellers are worth a look this week.",
  // Market-data front door (/markets), 2026-08-27: every keyless market tool gets purpose-written copy.
  "perp-funding-screener": "Every listed perpetual ranked by current funding rate, the most positive and most negative N with open interest and 24h volume beside each, from a live venue feed. Use it when an agent is screening for carry, basis or crowded positioning across the whole perp market in one call instead of polling each contract.",
  "perp-open-interest": "Perp open interest for one perpetual in coins and USD notional with its share of the venue total, or the top N contracts ranked by open interest plus the venue total. Use it when an agent needs positioning size for a market or a leaderboard of where leverage is concentrated right now.",
  "perp-klines": "OHLCV candles for one perpetual at any interval from 1 minute to 1 month, up to the venue's history, with a window summary of open, close, change, high, low and volume. Use it when an agent needs price history for a chart, a backtest or an indicator without an exchange account or API key.",
  "perp-orderbook": "The live level-2 perp order book for one market: best bid and ask, mid, spread in basis points, up to 20 levels a side with cumulative depth and bid/ask imbalance. Use it when an agent is sizing an order, checking liquidity before a trade or measuring book pressure at a point in time.",
  "perp-basis": "Perp premium and predicted funding (the basis) for one perpetual: mark versus oracle premium in percent and basis points, impact premium, current funding and the next funding per venue. Use it when an agent is evaluating a cash-and-carry, comparing funding across venues or deciding whether a perp is trading rich or cheap to spot.",
  "crypto-indicators": "RSI, MACD, EMA 20/50/200, SMA 20/50, Bollinger bands, ATR and VWAP computed deterministically from live candles for one coin and interval, with the latest series points and a one-line summary of trend, RSI zone and MACD cross. Use it when an agent needs standard technical indicators without fetching candles and computing them itself.",
  "crypto-market-pulse": "The whole crypto perp market in one call: advancers versus decliners, mean, median and volume-weighted 24h change, total open interest and volume, top contracts by volume, the day's gainers and losers, funding extremes and BTC and ETH at a glance. Use it when an agent needs a market snapshot before deciding what to look at next.",
  // 2026-11-16: the computed market answers. Each leads with what is worked
  // out per call and ends with the source credit.
  "funding-screener": `Perpetual funding for one coin compared across every listed derivatives venue in one call: open-interest-weighted and median funding, the gap between the highest and lowest venue, annualized carry, basis and open-interest concentration, with venues ranked against the median by annualized rate and percentile. Use it when an agent needs funding across exchanges rather than one venue's rate, or a board of coins by funding dispersion. ${COINGECKO_ATTRIBUTION}`,
  "stablecoin-depeg-watch": `Every USD stablecoin above a market-cap floor checked against its peg in one call, flagged ones first: deviation now in basis points, the worst deviation over 24 hours and 7 days, an on-peg, stressed or depegged status and the share of market cap on peg. Use it when an agent monitors stablecoin risk across the whole market or needs a depeg alert input. ${COINGECKO_ATTRIBUTION}`,
  "exchange-spread": `One coin's price on every major venue measured against the cross-venue median: deviation per venue in basis points, high-to-low and interquartile spread, quoted bid-ask, volume share and flags for stale or outlier tickers. Use it when an agent needs cross-exchange price dispersion or wants to know which venues price a coin away from the market. ${COINGECKO_ATTRIBUTION}`,
  "dex-pool-health": `Measured health of one DEX pool by network and address: a 0-100 score, liquidity tier, 24h turnover, buy share, the size distribution and wallet concentration of its latest trades, a price-impact estimate and flags for thin liquidity, new pools, one-sided flow and repeat-wallet trading. Use it when an agent is sizing a swap or screening a pool before it trades there. ${COINGECKO_ATTRIBUTION}`,
  "defi-screener": `Screen the DeFi category's largest tokens with computed columns: share of category market cap, turnover, 24h move against the category, 7-day move, drawdown from the high and dilution, sortable and filterable, with category totals. Use it when an agent needs a ranked DeFi token screen rather than a raw market list. ${COINGECKO_ATTRIBUTION}`,
  "dex-volume-board": `A network's decentralized exchanges ranked by share of 24h volume across its top pools, with liquidity share, turnover, pool count, buy share and a concentration index. Use it when an agent needs to know where on-chain spot volume trades on a network. ${COINGECKO_ATTRIBUTION}`,
  "chain-board": `Blockchains ranked by native asset: share of the whole crypto market cap, 24h move against the market, turnover, drawdown from the high and the chains each asset fuels with EVM chain ids. Use it when an agent compares chains by the market weight of their native asset. ${COINGECKO_ATTRIBUTION}`,
  "lending-rates": "Supply and borrow rates for the major assets on Aave v3 and Compound v3, read from the lending contracts on Ethereum, Base, Arbitrum One, OP Mainnet or Polygon at the latest block: APY and APR per market, utilization, and per asset which protocol pays more to suppliers and charges less to borrowers. Use it when an agent compares stablecoin or ETH lending yields across protocols from on-chain state.",
  // 2026-12-01: the weekly listing check found our listing matched "web search"
  // and "weather forecast" but none of our routes came back; these carry
  // the words a buyer types. The search copy keeps its "one call returns" lead
  // and stays short enough to ride the 402 header whole (scripts/test-front-door.js).
  "search": "Web search: one call returns up to 20 ranked web search results as clean JSON (title, URL, snippet, age, publish date) from an independent search index, with an optional freshness filter. Use it as the web search step of an agent that needs current pages on a topic. Results are marked untrusted external content.",
  "weather-current": `Current weather API for AI agents: the weather now anywhere on Earth: temperature, feels-like, humidity, wind, precipitation, cloud cover, pressure and conditions. Use it when an agent needs the weather in a place now. ${ATTRIBUTIONS["open-meteo"]}`,
  "weather-daily": `Weather forecast API for AI agents: the daily forecast anywhere on Earth, up to 16 days: high and low, precipitation, wind, UV, sunrise, sunset. Use it to plan a trip, event or outdoor work. ${ATTRIBUTIONS["open-meteo"]}`,
  // The Bazaar search reads the query's words in the listing text: these two
  // forecast routes lead with "weather forecast" as a buyer types it.
  "weather-hourly": `Hourly weather forecast API for AI agents: the forecast hour by hour anywhere on Earth, up to 168 hours. Use it to time outdoor work, travel or an event. ${ATTRIBUTIONS["open-meteo"]}`,
  "weather-forecast": "Weather forecast for a US location from the National Weather Service (api.weather.gov, public domain): give latitude and longitude and get the place plus the upcoming forecast periods with temperature, wind and conditions. Use it when an agent needs a US weather forecast by coordinates; US coverage only.",
  "search-lite": "Web search at a low cost, a quick sample as clean JSON: up to five ranked results with title, URL and snippet from an independent search index. Use it when an agent wants a first look at what a query returns, to check a topic has coverage or to pick one page to read, before paying for a full result page with freshness filtering. Each answer marks its results as untrusted external content.",
  "answer": "One call returns a direct answer to a natural-language question, written by a model from a live web search, with numbered source citations (URL, snippet) and a citation count. Use it when an agent needs a current answer plus the receipts to verify or follow up, instead of searching and reading several pages itself.",
  "search-news": "One call returns up to 50 recent news articles as clean JSON (title, URL, snippet, age, publish date, publisher, breaking flag). Use it for current events and headlines where a general web index lags.",
  "unit-convert": "Unit convert in one call: a value between units of length, mass, temperature, volume, area, speed, time, data, pressure, energy, power, angle and frequency, metric, US and imperial alike, from miles, kilograms and fahrenheit to psi, kilowatt-hours, btu and horsepower, plus historic Russian units such as versts and poods. Use it when an agent needs an exact conversion it can show rather than an estimate.",
  "extract": "Scrape URL to markdown: the main article content of one known URL with title, byline, excerpt and word count, boilerplate removed. Use it when an agent already has a URL and needs the text; for JavaScript-rendered pages that return an empty shell, use a browser render instead.",
  // The catalog text's first sentences alone are the cut it would get.
  "page-images": "One call lists the photos on a public web page, sliders and lightbox galleries included, each with its largest srcset URL, alt text, size in pixels where known and position, loading the page in headless Chromium and clicking its \"Next\" and \"view photos\" buttons. Use it for a gallery's pictures: tracking pixels, logos, icons and navigation images are left out, each named with its reason, and a lazy loader's real address is read. Addresses only: no image is stored. Deterministic code, no model.",
  "render": "Scrape a web page to markdown: one call returns its main content as clean markdown with title, word count and a report of any text the page hides from a reader, loaded in a real headless Chromium browser, JavaScript executed when the page needs it. Use it for single-page apps and JavaScript-heavy sites where a plain fetch returns an empty shell; a page whose served HTML carries its content is read without the browser.",
  "vin-decode": "Decode a vehicle VIN via the US NHTSA vPIC database: make, model, year, trim, body class, engine, fuel type, plant and vehicle type. Accepts full or partial VINs. Use it when an agent holds a VIN and needs the vehicle's official specification - live government data, no key.",
  "geo-lookup": "Resolve a US latitude/longitude to its county, state and census block FIPS codes via the US Census Bureau geocoder. Use it when an agent has coordinates and needs the administrative geography (jurisdiction, county, census block) - live government data, no key.",
  "hash": "Cryptographic hash of a text string - sha256 (default), sha512, sha1 or md5 - returned as hex and base64. Use it for content fingerprints, integrity checks and deterministic ids; pure computation, instant.",
  "sql-guard": "Review a SQL statement before running it against production: a pass / warn / block verdict naming concrete risks (unbounded UPDATE or DELETE, tautological WHERE, DROP, TRUNCATE, statement stacking, privilege changes, catalog writes) and, on pass, an Ed25519 certificate bound to the statement's SHA-256 that a database layer can verify before executing. Use it as the last check between an agent and a destructive query.",
  "route-execute": "Describe a task (or name a tool slug) and the Smart Order Router resolves the best-matching tool across this catalog and the open x402/MPP seller index, then runs it in the same call and returns the result with a receipt. Flat price covers any tool listed at $0.005 or less. Use it when an agent wants one paid request that both finds and executes the right capability.",
  "v1-chat-auto": "LLM inference with the model chosen server-side, as OpenAI-compatible AI chat completions: omit model and the gateway routes the prompt to the top-ranked model for its task (code, reasoning, long-context, general) from a fixed eval-derived ranking, failing over automatically on provider errors. Flat price per call, 16k chars in, 1024 tokens out, streaming supported. Use it as a drop-in OpenAI base_url when you want good answers without picking a model.",
  "v1-embeddings": "OpenAI-compatible text embeddings (text-embedding-3-small by default; 3-large and ada-002 supported), up to 64 inputs or 16k chars per call, returned in the standard OpenAI shape. A repeat of identical inputs within 10 minutes is free from cache to the payer that paid for it, paying again by its own EVM x402 signature, verified Tempo sender or credits key. Use it for semantic search, clustering and retrieval from any OpenAI SDK by changing base_url.",
  "image-ocr": "Extract text from a PNG or JPEG image - full text, overall confidence and per-line bounding boxes - from a URL or base64 payload, Tesseract on-device (no upstream API). Default English; other ISO 639-2 languages on request. Use it when an agent needs the words in a screenshot, scan or photo.",
  "memory-read": "Read persistent key-value memory scoped to the paying wallet: pass a key to get its stored JSON value, or omit it to list the namespace's keys with their update times and expiry. Reads the payer's own namespace by default, or one another wallet has granted it access to. Use it when an agent resumes a task and needs the state an earlier session wrote.",
  // 2026-11-12: the typed-judgment routes. Each listing reads whole beside
  // its input schema (the model enum on judge) and its sample-answer pointer
  // inside the per-route 402 budget (scripts/test-bazaar-descriptions.js).
  "judge": "Typed judgment on any content: ask typed questions and get answers your code can branch on. Send state and up to 8 questions keyed by your own ids: choice returns the pick, probabilities and confidence, score a fractional level index with probabilities, noul the probability of yes. Use it for routing, triage, classification and gating. Served by jev-latest with fallbacks; name one first with model. Model-backed, not deterministic.",
  "loop-gate": "Should an agent loop run another iteration? Send the goal, the last output and its iteration, plus optional maxIterations, budget, history and constraints; get back decision (continue, stop or escalate), reason, confidence (0 to 1), the checks behind it and a next step. Budget and iteration limits are checked in code first, with no model call; otherwise a judgment model answers. Use it between iterations.",
  // Under the 402 budget's description cut: the word cut of the catalog text
  // would leave a fragment.
  "sahm-rule": "Sahm Rule recession indicator, computed from the U.S. Bureau of Labor Statistics unemployment rate: it triggers when the 3-month average of US unemployment rises 0.50 points above the lowest 3-month average of the prior 12 months. Use it to check the signal; each answer is dated as retrieved. Source: U.S. Bureau of Labor Statistics.",
  // Under the 402 budget's description cut, so the FRED notice stays.
  "memory-write": "Persistent key-value memory scoped to the paying wallet: the x402 payment is the authentication, the wallet owns the namespace. Write any JSON value (up to 64KB) under a key, with an optional TTL, or delete it; read it back on any later session with the matching read route. Use it when an agent needs state that survives the session or crosses runs without an account or API key.",
  // 2026-08-22 additions: the new families' flagships. Bazaar is the one surface
  // where a buyer-side agent browses by DESCRIPTION rather than by name, so each
  // says what it answers and when to reach for it.
  "perp-funding": "Perp funding rate and history for one perpetual futures market, from a live derivatives venue: hourly rate, the 8-hour and annualized equivalents, the mark-vs-oracle premium, and a window of past prints with average, minimum, maximum and the share of prints that were positive. Use it when an agent needs to know what holding a leveraged position costs right now, or wants to detect a funding regime flip before sizing a trade.",
  "perp-markets": "Every listed perpetual futures market in one call: mark, oracle and mid price, 24-hour change, funding (hourly, 8-hour, annualized), open interest in coins and dollars, 24-hour notional volume and max leverage, sortable by volume, open interest, funding or change. Use it as the one-shot market map before drilling into a single symbol.",
  "sol-price": "USD prices for up to 50 Solana token mints in one call, each computed here from a liquidity pool account read on chain, with the pool, quote token, decimals and slot, plus depth and 24h momentum bands. Use it to price a wallet or a watchlist; a mint that cannot be priced is listed with the reason.",
  "sol-trending": "What Solana tokens are being pushed right now, computed over a public DEX pair index's top boosted tokens (paid promotion, a signal of marketing spend, not quality) and its newest token profiles, Solana only: each boost's rank, share of spend and band, link completeness, takeovers and overlap. Use it to find mints to check, then read their markets with sol-token-pairs.",
  "sol-token-safety": "Risk facts for one Solana token mint, read from the mint account on chain and a public token report: mint and freeze authority state, the share of the liquidity pool locked and the largest token accounts' share of supply. Each named fact found is listed with its value, what could not be checked is listed with why, and a notice says these are facts and not investment advice. Use it to read an unfamiliar token's facts or screen a list of mints. No verdict, rating or score.",
  // The catalog text's word cut would end before the output it makes.
  "v1-images-edit": "Edit an image with a prompt (model-backed) over x402 at a flat price per picture, on the OpenAI images.edit wire: one to 4 PNG or JPEG reference images (256 px a side or more, up to 6 MB each) as https URLs, base64 or data: URLs, or one multipart \"image\" file, each at full size, and a prompt in; one JPEG of about one megapixel in the first reference's aspect ratio out, from FLUX 3 Image Klein in about 10 seconds. Use it when an agent must change a picture it has, rather than drawing a new one.",
  "v1-images-fast": "Generate an image from a text prompt at a flat price per picture, no token math and no subscription: the OpenAI images request shape in, base64 PNG, JPEG or WebP out, with an automatic fallback model so a provider outage does not become your error. Use it when an agent needs a picture cheaply and predictably.",
  // Its input bounds (the prompt's length, the aspect ratios, the seconds)
  // and this text fill the per-route 402 budget together, so the text stays
  // near 300 characters (scripts/test-bazaar-listing-parity.js).
  "v1-videos": "Text-to-video: a short clip from a text prompt, priced per second: a 720p clip of 4 to 10 seconds, silent or with sound, returned inline as base64 MP4, with the price for the length and sound asked quoted in the 402 before you pay. Use it when an agent needs motion, not a still, at a known cost.",
  "v1-videos-clip": "Text-to-video: generate a short video clip from a text prompt at a flat price per clip: a four-second silent 720p clip returned inline as base64 MP4, with the length and sound fixed so the price never moves. Use it when an agent needs motion rather than a still, and needs one fixed price, not a per-second quote.",
  "v1-videos-clip-lite": "Text to video at the lowest price here (model-backed): generate a four-second silent 480p clip from a text prompt, returned inline as base64 MP4. One model makes it, Grok Imagine Video 1.5 Lite, with no failover: if it fails, the call answers an error and no other model is tried. Use it for drafts, previews and many clips at a fixed price.",
  // 2026-12-17: the searched words first (a directory search matches the query
  // against a listing's name and opening words), then what comes back and when
  // to pick it. Each stays at least as long as the catalog text the 402 listed
  // before it, and inside the budget that keeps its sample output and input
  // bounds (scripts/test-bazaar-listing-parity.js). Prices and tier caps that
  // the catalog derives are left to the 402 and the catalog text.
  "v1-chat-messages": "AI chat completions (LLM inference), compatible with the Anthropic Messages wire format: point the Anthropic SDK (or Claude Code / the Agent SDK) at base_url https://agent402.tools/v1 and pay per call in USDC, no API key, no signup. Same models, caps and price as this tier's OpenAI-format chat route, served through the Messages wire (Claude natively, others translated), streaming supported. Use it when an agent built on the Messages format needs a model it holds no key for, one call at a time.",
  "v1-images": "Text to image: generate an image from a text prompt on the OpenAI images wire over x402. Point any OpenAI SDK's images.generate() at base_url https://agent402.tools/v1 and pay per image in USDC, no API key, no signup. Served by FLUX.2 Pro with MAI-Image-2.6 Flash as the failover; prompt in (up to 4k chars), one 1024x1024 PNG out as inline base64, one image per call. Use it when an app built on an OpenAI SDK needs a picture without an account.",
  "v1-images-edit-pro": "Edit an image at higher fidelity (model-backed) over x402 on the OpenAI images.edit wire, for a series that keeps one character or style: send the same reference pictures (a character sheet, earlier pages) with each prompt. One to 4 PNG or JPEG references (256 px a side or more, up to 6 MB each) as https URLs, base64 or data: URLs in JSON, or one as a multipart \"image\" file. Use it when an edit must hold a likeness from picture to picture.",
  "image-animate": "Image to video: animate a photo (model-backed) over x402. Send a PNG or JPEG (an https URL, base64 or a data: URL; up to 6 MB, 256 px a side or more) with a motion prompt, and get one 720p MP4 video (inline base64) that opens on it, 4 to 10 seconds long, silent or with sound, from Veo 3.1 Lite with Grok Imagine Video 1.5 Lite as the failover. The price is per second and is quoted in the 402 before you pay. Use it when a picture needs motion and you want to choose the length or to add sound.",
  "image-animate-clip": "Animate a photo: image to video (model-backed) over x402 at a fixed price. Send a PNG or JPEG (an https URL, base64 or a data: URL; up to 6 MB, 256 px a side or more) with a motion prompt, and get one silent 4-second 720p clip (MP4, inline base64) that opens on it. The clip keeps the picture's shape, or the nearest one made (named in aspect_note), and returns when it is ready, up to 4 minutes. Use it when an agent has a still picture and needs a short clip at one known price.",
  "transcribe-pro": "Transcribe audio of up to 10 minutes to text (model-backed, gpt-transcribe, the same model as the standard tier): send the URL of an audio file of up to 25 MB. Returns the transcript text, language and duration; diarize:true adds speaker labels, word timestamps and a language confidence score, and format:\"srt\" adds SubRip subtitles (srt) cut from those timestamps. No API key needed; pay per call via x402. Use it when a recording is longer than the standard tier's 4 minutes.",
  "v1-audio-transcriptions": "Transcribe audio to text on OpenAI's transcription wire: POST multipart/form-data with a file part and get the transcript back. Point any Whisper-shaped SDK at this gateway and pay per call with USDC, no account and no API key. Up to four minutes of audio a call; a format field of \"srt\" adds SubRip subtitles (srt) to the JSON answer. A transient upstream failure gets one more attempt in the same time limit. Use it when an agent holds the audio file and uploads it, rather than sending a link.",
  "wallet-balance": "Wallet balance for an address on Ethereum, Base, Polygon, Arbitrum One, or OP Mainnet: the native coin balance (ETH or POL) plus every ERC-20 holding, as clean decimal balances (already scaled by token decimals) with symbol and contract. Use it when an agent needs to know what a wallet holds, to display in a UI or feed into a portfolio tool.",
  "stablecoin-peg": `Stablecoin peg check for top USD stablecoins (USDT, USDC, DAI and more, or your own list): deviation in basis points now and worst over 24h, share of listed market cap, and an on-peg, stressed or depegged status (within 50 bps, within 200 bps, beyond). Use it when an agent needs to know a coin holds its peg. ${COINGECKO_ATTRIBUTION}`,
  "site-crawl": "Crawl a website from a starting URL and return each page as clean markdown: breadth-first over internal links, bounded by page count and depth, honoring robots.txt, with per-page title, status, depth and outbound links. Use it when an agent needs a whole section of a site rather than a single known page.",
  "asset-transfers": "Token and native transfer history for any EVM address across major chains: direction, counterparty, asset, exact decimal value, block and transaction hash, filterable by category and block range with a cursor for paging. Use it to reconstruct what an address actually did, rather than only what it holds now.",
});

/** Bazaar-only titles (the listing's serviceName), by slug: a title that
 *  names what the tool does in the words a buyer searches with, where the
 *  catalog name does not. Every other surface keeps the catalog name. Each
 *  stays printable ASCII within SERVICE_NAME_MAX and distinct from every
 *  other listing's serviceName (scripts/test-bazaar-descriptions.js).
 *  Read 2026-12-16 on the discovery search: a listing whose serviceName is
 *  the query's own words comes back first, ahead of listings with far more
 *  paid calls ("daily weather forecast" returned weather-daily first), while
 *  the same listing was absent for "weather forecast", where shorter names
 *  matched closer. So a title here is the searched phrase with no qualifier;
 *  the description keeps the detail. */
export const BAZAAR_SERVICE_NAMES = Object.freeze({
  "extract": "Scrape URL to markdown",
  "render": "Scrape a web page",
  "v1-chat": "AI chat completions",
  "v1-chat-messages": "AI chat: Messages format",
  "v1-chat-metered": "LLM chat completion: metered",
  "v1-videos": "Text to video",
  "v1-videos-clip": "Text to video clip",
  "v1-videos-clip-lite": "Generate a video",
  "image-animate": "Image to video",
  "image-animate-clip": "Animate a photo",
  "v1-images": "Text to image",
  "v1-images-fast": "Generate an image",
  "v1-images-pro": "Image from text",
  "v1-images-edit": "Edit an image",
  "transcribe": "Transcribe audio",
  "wallet-balance": "Wallet balance",
  "stablecoin-peg": "Stablecoin peg",
  "weather-current": "Current weather",
  "weather-daily": "Weather forecast",
});
/** Bazaar-only tags, by slug, placed after the category ahead of the tool's
 *  own tags (bazaarTagsFor): the phrase a buyer searches with for the tool. */
export const BAZAAR_TAG_LEADS = Object.freeze({
  "extract": Object.freeze(["scrape url to markdown", "url to markdown"]),
  "v1-chat-metered": Object.freeze(["llm chat completion"]),
  "weather-current": Object.freeze(["current weather"]),
  "weather-daily": Object.freeze(["weather forecast"]),
});
/** Bazaar-only output schemas, by slug: the answer's fields as the 402
 *  lists them, with the units and meanings a typed schema read from the
 *  example cannot carry (local time, mm, %, hPa, the unit fields), in place of
 *  that schema. The example beside it is unchanged. Each stays inside
 *  BAZAAR_SCHEMA_MAX_BYTES and validates the tool's published example, and
 *  its required list is the example's present top-level fields
 *  (scripts/test-bazaar-descriptions.js); the route's listing still fits
 *  CHALLENGE_VARIABLE_MAX_BYTES with nothing cut (scripts/test-bazaar-contracts.js). */
const NUM = Object.freeze({ type: "number" });
const STR = Object.freeze({ type: "string" });
export const BAZAAR_OUTPUT_SCHEMAS = Object.freeze({
  "weather-current": Object.freeze({ type: "object", properties: { lat: NUM, lon: NUM, current: { type: "object", description: "Local time; temperatures in unit, wind in windUnit, precipitation mm, humidity, cloudCover %, pressure hPa" }, source: STR }, required: ["lat", "lon", "current", "source"] }),
  "weather-daily": Object.freeze({ type: "object", properties: { lat: NUM, lon: NUM, days: { type: "array", description: "Per local date; temperatures in unit, wind in windUnit, precipSum mm, precipProbability %", items: { type: "object" } }, source: STR }, required: ["lat", "lon", "days", "source"] }),
  "weather-hourly": Object.freeze({ type: "object", properties: { lat: NUM, lon: NUM, hours: { type: "array", description: "One per local hour; temperature in unit, wind in windUnit, precipitation mm, humidity, precipProbability, cloudCover %", items: { type: "object" } }, source: STR }, required: ["lat", "lon", "hours", "source"] }),
  "extract": Object.freeze({ type: "object", properties: { url: STR, title: STR, byline: { type: ["string", "null"] }, excerpt: STR, wordCount: NUM, markdown: { type: "string", description: "Article text as markdown" }, hiddenContent: { type: "object", description: "Hidden text counts, instruction-like quotes" }, untrustedContent: { type: "boolean" } }, required: ["url", "title", "excerpt", "wordCount", "markdown", "hiddenContent", "untrustedContent"] }),
});

// Each catalog route's discovery block as its own 402 declares it (route ->
// the declared extensions.bazaar, before the per-request method is written
// in), kept by the last buildPaymentMiddleware. The referral copies under
// /ref read it (publicBazaarOf) so their 402 lists the same input, schema
// and example the public route lists.
const LISTED_BAZAAR = new Map();
/** The extensions.bazaar block the public route `route` ("GET /api/x")
 *  returns in its 402, with the request method written in as the vendor's
 *  own extension writes it; null when the route lists none (or the payment
 *  middleware has not been built). */
export function publicBazaarOf(route) {
  const declared = typeof route === "string" ? LISTED_BAZAAR.get(route) : null;
  if (!declared) return null;
  const sp = route.indexOf(" ");
  const method = sp > 0 ? route.slice(0, sp) : "GET";
  const path = sp > 0 ? route.slice(sp + 1) : route;
  try {
    return bazaarResourceServerExtension.enrichDeclaration(structuredClone(declared), { method, adapter: { getPath: () => path } });
  } catch { return null; }
}

export async function buildPaymentMiddleware({ walletAddress, network, baseUrl, catalog, extraRoutes = {}, mcpRoutes = [] }) {
  LISTED_BAZAAR.clear();
  // The origin an unconfirmed settle's refund lookup names (markUnconfirmedStop).
  publicOrigin = typeof baseUrl === "string" && baseUrl ? baseUrl.replace(/\/+$/, "") : null;
  routeSlugOf = (route) => {
    const def = typeof route === "string" && catalog && Object.prototype.hasOwnProperty.call(catalog, route) ? catalog[route] : null;
    return typeof def?.slug === "string" ? def.slug : null;
  };
  const networks = enabledNetworks(network);
  const caip2List = networks.map((n) => NETWORKS[n]);
  let evmCaip2 = caip2List.filter((c) => c.startsWith("eip155:"));
  let svmCaip2 = caip2List.filter((c) => c.startsWith("solana:"));
  let stellarCaip2 = caip2List.filter((c) => c.startsWith("stellar:"));
  let avmCaip2 = caip2List.filter((c) => c.startsWith("algorand:"));

  // Facilitator routing. x402ResourceServer accepts a LIST of facilitator
  // clients: at sync it asks each for its /supported kinds and routes every
  // verify/settle by the payment's (network, scheme), earlier clients winning
  // ties. NB a facilitator that is down at sync only logs a warning INSIDE
  // initialize(), but its networks stay in every route's accepts — and route
  // validation then 500s EVERY paid route, not just that rail (the 2026-08-01
  // Celo outage). The boot /supported guard below exists for exactly that.
  //
  //   - Single network (default): unchanged — CDP (Bazaar discovery +
  //     fee-free Base settlement) or FACILITATOR_URL.
  //   - Multi-chain: CDP FIRST, PayAI second. Base settlement must stay on
  //     CDP: the Bazaar harvester only indexes/refreshes a listing when it
  //     observes a payment settle through CDP, so moving Base to PayAI would
  //     silently degrade marketplace discovery for the chain that actually
  //     earns. PayAI covers the chains CDP doesn't settle (Solana, Polygon,
  //     Arbitrum — free tier 10k settlements/month).
  const isMultiChain = networks.length > 1;
  const facilitatorClients = [];
  // Labels ride alongside facilitatorClients (same index) so the boot-time
  // /supported probe below can NAME the facilitator that failed — "a rail
  // was dropped" without which one is a debugging session, not a log line.
  const facilitatorLabels = [];
  const facilitatorLabelOfs = [];
  // getSupported is memoized per INSTANCE (60s, shared in-flight promise):
  // the boot /supported probe below, the upto gate, and @x402's own
  // initialize() would otherwise each refetch within seconds of each other —
  // three fetches per facilitator per boot, plus a keep-alive race (the
  // first fetch primes an idle socket that can close exactly as the next
  // fetch reuses it, a spurious "TypeError: fetch failed" that reads as a
  // facilitator outage). Failures are never cached, so a transient boot
  // error is retried live by whoever asks next; re-initializations past the
  // TTL fetch live. Patching the instance keeps NetworkFilteredFacilitatorClient's
  // override in the chain (the memo wraps the FILTERED view, same as callers saw).
  const memoizeGetSupported = (client, ttlMs = 60_000) => {
    const orig = client.getSupported.bind(client);
    let cache = null;
    client.getSupported = async () => {
      if (cache && Date.now() - cache.at < ttlMs) return cache.promise;
      // Every replica names the same facilitator signer (src/upto-signer.js).
      const entry = { at: Date.now(), promise: orig().then(pinFacilitatorSigners) };
      cache = entry;
      try {
        return await entry.promise;
      } catch (e) {
        if (cache === entry) cache = null;
        throw e;
      }
    };
    // A request of its own, past any read still in flight (the boot read's
    // later tries, src/boot-supported-read.js): an answer becomes the memo,
    // so the x402 init and every later caller read it; a failure leaves the
    // memo as it was.
    client.__a402FreshSupported = async () => {
      const value = await orig().then(pinFacilitatorSigners);
      cache = { at: Date.now(), promise: Promise.resolve(value) };
      return value;
    };
    return client;
  };
  // Every facilitator base URL we register, so a non-JSON error from one of
  // them gets diagnosed instead of quoted. See facilitator-diagnostics.js: the
  // vendor truncates an error body at 200 chars, which for an HTML page is
  // spent entirely on markup, and that is why 15 settle failures on
  // 2026-08-07 could not be told apart from an edge refusing our egress.
  const facilitatorUrls = [];
  // FACILITATOR_HOST_KEYS: malformed entries by position, then a count of the
  // listed hosts. Never a host or a key (src/facilitator-host-keys.js).
  for (const line of facilitatorHostKeysBootLines()) (line.startsWith("WARNING") ? console.warn : console.log)(line);
  // caip2 -> the one routing client that may list it (chooseListedPrimary
  // with exclusive: true). Read at each /supported call; empty unless such a
  // rail is enabled, and then only its network is removed elsewhere.
  const exclusiveNetworkOwners = new Map();
  const withoutNetworksOwnedElsewhere = (client) => {
    if (!client || typeof client.getSupported !== "function" || client.__a402ExclusiveStrip) return client;
    const orig = client.getSupported.bind(client);
    client.getSupported = async (...args) => {
      const sup = await orig(...args);
      if (!exclusiveNetworkOwners.size || !sup || !Array.isArray(sup.kinds)) return sup;
      const foreign = (n) => exclusiveNetworkOwners.has(n) && exclusiveNetworkOwners.get(n) !== client;
      if (!sup.kinds.some((k) => foreign(k?.network))) return sup;
      return { ...sup, kinds: sup.kinds.filter((k) => !foreign(k?.network)) };
    };
    client.__a402ExclusiveStrip = true;
    return client;
  };
  // `labelOf(network)`, when given, names the client per chain in its errors
  // and in the first-tried map (one client serving Base and Solana).
  const addFacilitator = (label, client, { labelOf = null } = {}) => {
    // Name the facilitator in its own errors. The failure hooks log the chain
    // and never the client, so a Polygon failure could read as Coinbase's
    // words while PayAI owns that chain and may never have been reached.
    labelFacilitatorErrors(labelOf || label, client);
    // Every pending settle answer is noted on its payload (its transaction,
    // whether it came as a 5xx, and this facilitator's label), so each noted
    // transaction is read and booked under the facilitator that named it, and
    // a transfer then proven, here or by this facilitator's own retry, is not
    // left counted as a facilitator failure (src/pending-settle.js). Another
    // client's success after those answers (a settle fallback) proves none of
    // their transactions: it is counted as fallbackSettled and their 5xx
    // answers stay counted.
    notePendingSettleAnswers(client, client?.url || client?.config?.url || client?.options?.url, {
      via: label,
      onSettledAfterPending: (notes, payload) => forgivePendingAnswers(notes, { network: payload?.accepted?.network, outcome: "retrySettled" }),
      onSettledByOther: (notes, payload) => countPendingOutcome(notes, { network: payload?.accepted?.network, outcome: "fallbackSettled" }),
    });
    // Arc is Circle's alone. @x402 routes a network to the FIRST client whose
    // /supported lists it, and CDP/PayAI are registered before Circle, so a
    // general facilitator that starts listing Arc would take its payments past
    // the Circle client's preflight. Every other client's answer has the Arc
    // networks removed, so only the Circle client can verify or settle Arc.
    if (!(client instanceof CircleFacilitatorClient)) withoutArcKinds(client);
    // A network settled only through its operator-listed facilitators (Ink)
    // is likewise removed from every other routing client's answer, so a
    // client registered earlier that also lists it cannot take its payments.
    withoutNetworksOwnedElsewhere(client);
    facilitatorClients.push(memoizeGetSupported(client));
    facilitatorLabels.push(label);
    facilitatorLabelOfs.push(labelOf);
    facilitatorRegistry.push({ label, client: facilitatorClients[facilitatorClients.length - 1] });
    // Clients expose their base URL as `url`; a subclass that does not is
    // simply not diagnosed rather than a boot failure.
    const u = client?.url || client?.config?.url || client?.options?.url;
    if (u) { facilitatorUrls.push(u); registerFacilitatorUpstream(u); }
    installFacilitatorDiagnostics(facilitatorUrls);
    return client;
  };
  // A facilitator reached only through a per-request scope (never a routing
  // client, so @x402 never routes another network to it): the same error
  // labels, pending-settle notes, signer pinning and diagnostics as above.
  const wireSideFacilitator = (label, client) => {
    labelFacilitatorErrors(label, client);
    notePendingSettleAnswers(client, client?.url || client?.config?.url || client?.options?.url, {
      via: label,
      onSettledAfterPending: (notes, payload) => forgivePendingAnswers(notes, { network: payload?.accepted?.network, outcome: "retrySettled" }),
      onSettledByOther: (notes, payload) => countPendingOutcome(notes, { network: payload?.accepted?.network, outcome: "fallbackSettled" }),
    });
    withoutArcKinds(client);
    memoizeGetSupported(client);
    const u = client?.url || client?.config?.url || client?.options?.url;
    if (u) { facilitatorUrls.push(u); registerFacilitatorUpstream(u); }
    installFacilitatorDiagnostics(facilitatorUrls);
    return client;
  };
  // PayAI's Solana settles report an on-chain "insufficient funds" failure as
  // `settle_exact_svm_transaction_confirmation_timed_out` - measured
  // 2026-08-03 when our best Solana buyer drained its wallet to $0 and its
  // last four purchases all "timed out". That wording reads as a seller
  // outage: the buyer's agent logs tell its operator to wait, and our own
  // settle_failed telemetry sent us hunting a rail problem. So on an
  // ambiguous Solana settle failure we measure the payer's balance and, only
  // when it is genuinely below the price, rewrite the receipt to
  // `insufficient_funds` with a self-explaining message. Specific reasons are
  // never overwritten, an unreadable balance changes nothing, and the payer
  // comes from the facilitator's own result/error - never the payload (the
  // stellar-confirm lesson). Both failure shapes are covered: the graceful
  // { success:false } return AND the thrown SettleError, because @x402/core
  // builds the buyer's 402 receipt from whichever one it gets.
  class SvmClarifyingFacilitatorClient extends FacilitatorClient {
    async settle(paymentPayload, paymentRequirements) {
      const network = paymentRequirements?.network;
      try {
        const res = await super.settle(paymentPayload, paymentRequirements);
        if (res?.success === false) {
          const fix = await clarifySvmSettleFailure({
            network, reason: res.errorReason || res.errorMessage,
            payer: settlePayerOf(res), requirements: paymentRequirements,
          }).catch(() => null);
          if (fix) {
            console.warn(`[payments] solana settle failure clarified: ${res.errorReason} -> ${fix.reason} (${fix.message})`);
            return { ...res, errorReason: fix.reason, errorMessage: fix.message };
          }
        }
        return res;
      } catch (e) {
        const fix = await clarifySvmSettleFailure({
          network, reason: e?.errorReason || e?.message,
          payer: settlePayerOf(e), requirements: paymentRequirements,
        }).catch(() => null);
        if (fix) {
          console.warn(`[payments] solana settle failure clarified: ${e?.errorReason || e?.message} -> ${fix.reason}`);
          e.errorReason = fix.reason;
          e.errorMessage = fix.message;
        }
        throw e;
      }
    }
  }

  let payAiClient = null;
  if (isMultiChain) {
    const cdpConfig = await resolveCdpFacilitatorConfig();
    if (cdpConfig) {
      addFacilitator("CDP (Base)", new FacilitatorClient(cdpConfig), { labelOf: cdpLabelOf });
    } else {
      console.warn(
        "WARNING: multi-chain mode without CDP keys - Base will settle via PayAI and the " +
          "x402 Bazaar will stop indexing/refreshing this seller's listings. Set " +
          "CDP_API_KEY_ID + CDP_API_KEY_SECRET to keep Base on CDP (Bazaar discovery + fee-free)."
      );
    }
    payAiClient = addFacilitator("PayAI", new SvmClarifyingFacilitatorClient(await resolvePayAIFacilitatorConfig()));
    // An operator-tagged request may settle here on purpose while the boot
    // order stays CDP first for everyone else (src/settle-preference.js).
    registerSettlePreference("payai", payAiClient, "PayAI");
    // BNB Chain is PayAI's alone: no other routing client may list it, so its
    // accept is never verified or settled by a facilitator that was not asked
    // whether it knows the token.
    if (bnbRailEnabled() && evmCaip2.includes(BNB_CAIP2)) exclusiveNetworkOwners.set(BNB_CAIP2, payAiClient);
    console.log(
      `Multi-chain facilitator routing: ${cdpConfig ? "CDP first on every chain its /supported lists (Base, Bazaar; Solana since its table grew), PayAI for the rest and as the settle fallback" : "PayAI (all chains)"}`
    );
  } else if ((network === "robinhood" && ROBINHOOD_FACILITATOR_URL) || (network === "ink" && INK_FACILITATOR_URLS.length)) {
    // Robinhood-ONLY server: the dedicated USDG facilitator client (pushed
    // below via robinhoodEnabled) is the only one needed. The generic resolver
    // would demand CDP keys or FACILITATOR_URL — neither settles chain 4663 —
    // and crash boot. (A robinhood-only server with a generic FACILITATOR_URL
    // and no ROBINHOOD_FACILITATOR_URL still takes the resolver path below,
    // preserving the pre-rename behavior.)
  } else {
    addFacilitator(`primary (${network})`, new FacilitatorClient(await resolveFacilitatorConfig(network)));
  }
  // A rail settled through an operator-listed, ordered facilitator list
  // (ROBINHOOD_FACILITATOR_URL, INK_FACILITATOR_URL). Which listed facilitator
  // settles first: with more than one listed, the first (in list order) whose
  // /supported confirms exact on `caip2` at boot, so a first entry that is
  // down at boot does not take the rail off the offer while a later one is
  // healthy (the boot guard below drops a network no routing facilitator
  // advertises, until the next restart). The rest stay its settle fallback,
  // in list order, pushed onto `fallbacks` (the array the failure hook reads).
  // None confirms: the first settles, exactly as before. Skipped offline
  // (X402_SYNC_ON_START=false). `exclusive`: the primary routes `caip2` only,
  // and no other routing client may list `caip2`. Two steps, so the caller
  // registers the chosen client (addFacilitator) between them, in the order
  // the boot always ran: choose, register, then the fallbacks.
  const chooseListedPrimary = async ({ caip2, chain, urls, publicIndexChain, exclusive = false }) => {
    const entries = urls.map((url) => ({ url, client: new FacilitatorClient({ url }) }));
    let first = 0;
    let boot = null;
    if (entries.length > 1 && process.env.X402_SYNC_ON_START !== "false") {
      boot = await firstConfirmedFacilitator(entries, { network: caip2 });
      if (boot.index > 0) {
        first = boot.index;
        console.warn(`WARNING: ${chain}: ${entries[0].url} did not confirm exact on ${caip2} at boot; ${entries[first].url} settles first, the rest stay settle fallbacks in list order`);
      } else if (boot.index < 0) {
        console.warn(`WARNING: ${chain}: no listed facilitator confirmed exact on ${caip2} at boot; ${entries[0].url} stays first`);
      }
      // The boot guard below reads the chosen client's /supported once more:
      // it is answered from this read instead of a second fetch.
      if (boot.index >= 0) primeSupportedOnce(entries[first].client, boot.results[first].supported);
    }
    const primaryUrl = entries[first].url;
    // The public-index disclosure names the facilitator that settles first.
    setPublicIndexBootFacilitator(publicIndexChain, primaryUrl);
    // Its graceful refusals are told apart from its HTTP errors, which the
    // library hands the failure hook in the same shape (gracefulRefusalOf).
    const primary = markGracefulRefusals(entries[first].client);
    if (exclusive) {
      // Routes this network only, so it cannot win a chain another client owns.
      const orig = primary.getSupported.bind(primary);
      primary.getSupported = async (...args) => {
        const sup = await orig(...args);
        return sup && Array.isArray(sup.kinds) ? { ...sup, kinds: sup.kinds.filter((k) => k?.network === caip2) } : sup;
      };
      exclusiveNetworkOwners.set(caip2, primary);
    }
    return { entries, first, boot, primaryUrl, primary };
  };
  const wireListedFallbacks = ({ caip2, chain, label, listName, recheckMs, fallbacks }, { entries, first, boot }) => {
    entries.forEach(({ url, client }, i) => {
      if (i === first) return;
      const name = `${label} fallback (${url})`;
      labelFacilitatorErrors(name, client);
      registerFacilitatorUpstream(url);
      // revertRetry: a reverted transfer may go to this facilitator; the
      // default chain (PayAI/Solvador) is reached only by a pre-broadcast refusal.
      fallbacks.push({ name, client, url, revertRetry: true, confirmed: false, bootRead: boot ? boot.results[i] : null });
    });
    if (fallbacks.length) {
      console.log(`${chain}: settle fallback ${fallbacks.map((f) => f.name).join(" -> ")} (PAYMENT_SETTLE_FALLBACK; after a refusal that moved no money)`);
      // A fallback is tried only once its /supported has answered with exact
      // on `caip2` (confirmed). One that answers without it could only
      // fail: dropped, loudly. One that cannot be reached is not tried yet and
      // is asked again in the background until it answers. A fallback the
      // boot read above already confirmed is not asked again.
      for (const f of [...fallbacks]) {
        const read = f.bootRead;
        delete f.bootRead;
        if (read?.confirmed) { f.confirmed = true; continue; }
        confirmListedFallback(f, {
          network: caip2, chain, listName, recheckMs,
          onDrop: () => { const i = fallbacks.indexOf(f); if (i >= 0) fallbacks.splice(i, 1); },
        });
      }
    }
  };
  // Robinhood Chain / USDG settles through the operator-configured external
  // facilitator (ROBINHOOD_FACILITATOR_URL), added only when the chain is
  // actually enabled, so the default USDC path is untouched. That facilitator
  // advertises only eip155:4663, so it wins that one route without disturbing
  // CDP (Base) or PayAI (the rest).
  //
  // CRITICAL: if `robinhood` is listed in PAYMENT_NETWORKS but no facilitator
  // URL is set, DROP it from the offered networks entirely (below) — NOT just
  // its facilitator client. Registering a scheme / advertising an `accepts`
  // entry for a network that no facilitator can settle makes EVERY 402
  // challenge throw, which surfaces as a 500 on ALL paid endpoints (buyers
  // can't pay anything). Degrading robinhood to "not offered" keeps the rest
  // of the gateway serving; it returns the moment ROBINHOOD_FACILITATOR_URL is set.
  const robinhoodEnabled = evmCaip2.includes(ROBINHOOD_CAIP2) && !!ROBINHOOD_FACILITATOR_URL;
  if (cashcatAcceptRequested() && !robinhoodEnabled) console.warn("WARNING: ROBINHOOD_CASHCAT_ACCEPT=on refused: Robinhood Chain is not offered; the CASHCAT accept stays off");
  if (evmCaip2.includes(ROBINHOOD_CAIP2) && !ROBINHOOD_FACILITATOR_URL) {
    console.warn(
      "WARNING: PAYMENT_NETWORKS enables `robinhood` but ROBINHOOD_FACILITATOR_URL is unset - " +
        "dropping Robinhood Chain/USDG from the offered networks (other chains unaffected). " +
        "Set ROBINHOOD_FACILITATOR_URL to enable it."
    );
    evmCaip2 = evmCaip2.filter((c) => c !== ROBINHOOD_CAIP2);
  }
  // The rest of the list: Robinhood's settle fallback, in order. They are not
  // registered as routing facilitators (addFacilitator), so none of them can
  // take a payment on any network (several also list Base or Arc) except as
  // a fallback the failure hook hands a refused Robinhood settle to.
  const robinhoodFallbacks = [];
  // Our own relayer (ROBINHOOD_RELAYER_KEY): the last of Robinhood's settle
  // fallbacks, after every listed facilitator (src/robinhood-relayer.js).
  let ownRelayer = null;
  // With our relayer: an ambiguous facilitator failure on Robinhood is read on
  // chain instead of stopping the chain (src/robinhood-outage.js).
  let robinhoodOutage = null;
  if (robinhoodEnabled) {
    const chosen = await chooseListedPrimary({ caip2: ROBINHOOD_CAIP2, chain: "Robinhood Chain", urls: ROBINHOOD_FACILITATOR_URLS, publicIndexChain: "robinhood" });
    const robinhoodPrimaryUrl = chosen.primaryUrl;
    const robinhoodPrimary = chosen.primary;
    addFacilitator(`Robinhood (${robinhoodPrimaryUrl})`, robinhoodPrimary);
    console.log(`Robinhood Chain: settling USDG (${USDG.asset}) via facilitator ${robinhoodPrimaryUrl}`);
    wireListedFallbacks({ caip2: ROBINHOOD_CAIP2, chain: "Robinhood Chain", label: "Robinhood", listName: "Robinhood's", recheckMs: ROBINHOOD_FALLBACK_RECHECK_MS, fallbacks: robinhoodFallbacks }, chosen);
    if (robinhoodRelayerKeySafe()) {
      try {
        const { createOwnRelayerClient } = await import("./robinhood-relayer.js");
        const { evmRpcFor } = await import("./evm-rpcs.js");
        // One client everywhere (the gas order, the fallback list, the outage
        // path): a payment it refused with nothing sent is never re-asked.
        // CASHCAT (src/cashcat-accept.js): the relayer takes its Permit2 path
        // only when the switch asks for it; the boot gate below decides.
        const { CASHCAT } = await import("./cashcat-quote.js");
        const client = withOwnRefusalMemo(createOwnRelayerClient({ key: robinhoodRelayerKeySafe(), network: ROBINHOOD_CAIP2, asset: USDG.asset, payTo: walletAddress, rpcUrl: evmRpcFor(ROBINHOOD_CAIP2), permit2Tokens: cashcatAcceptRequested() ? [CASHCAT.address] : [],
          // The CASHCAT gas floor and the gas breaker (src/cashcat-accept.js,
          // src/cashcat-gas-breaker.js), read at settle time.
          permit2MinUnits: () => cashcatSettleFloorUnits(),
          onPermit2GasLost: (e) => cashcatGasBreaker()?.noteFailedSettle(e) }));
        ownRelayer = { name: client.name, client, url: null, revertRetry: true, confirmed: true, own: true };
        const { createRobinhoodOutage } = await import("./robinhood-outage.js");
        robinhoodOutage = createRobinhoodOutage({ network: ROBINHOOD_CAIP2, token: USDG.asset, treasury: walletAddress, rpcUrl: evmRpcFor(ROBINHOOD_CAIP2), relayer: client });
        console.log(`Robinhood Chain: own relayer ${client.address} enabled as the last settle fallback (our sales only, priced at least $${robinhoodRelayerMinPriceUsd()}; pays gas only when the listed facilitators fail)`);
        // While the listed facilitator's settlement signer reads dry, our
        // relayer settles first and the facilitator is not asked; a reading
        // that shows it funded again puts it first (src/robinhood-order.js).
        robinhoodOrder = createRobinhoodOrder({ host: hostOfUrl(robinhoodPrimaryUrl), store: await stateDbOrderStore(ROBINHOOD_CAIP2) });
        // The stored clock is read before the first status read (bounded: the store is advisory).
        await Promise.race([robinhoodOrder.synced(), new Promise((r) => setTimeout(r, 3000).unref?.())]);
        withRobinhoodGasOrder(robinhoodPrimary, { order: robinhoodOrder, relayer: client });
        startRobinhoodOrderRefresh(robinhoodOrder);
        if (cashcatAcceptRequested()) await enableCashcatAccept({ primary: robinhoodPrimary, relayer: client, treasury: walletAddress, rpcUrl: evmRpcFor(ROBINHOOD_CAIP2) });
      } catch (e) {
        console.warn(`WARNING: own Robinhood relayer not enabled (${String(e?.message || e).slice(0, 120)})`);
      }
    }
    if (cashcatAcceptRequested() && !cashcatAcceptOn() && !ownRelayer) console.warn("WARNING: ROBINHOOD_CASHCAT_ACCEPT=on refused: our own Robinhood relayer is not on (ROBINHOOD_RELAYER_KEY), and it is the only CASHCAT settler; the CASHCAT accept stays off (USDG is unchanged)");
    // Gas runway of every listed facilitator's settlement signer, so an empty
    // gas wallet reads on facilitatorFunds before settlements start failing.
    if (process.env.X402_SYNC_ON_START !== "false" && !/^off$/i.test(String(process.env.FACILITATOR_GAS_CHECK || "").trim())) {
      startFacilitatorGasCheck({
        network: ROBINHOOD_CAIP2,
        urls: () => gasCheckUrls(robinhoodPrimaryUrl, robinhoodFallbacks),
        ownSigners: ownRelayer ? [{ label: ownRelayer.name, signer: ownRelayer.client.address, followsAmbiguous: true, coversLowestPrice: () => ownRelayerCoversLowestPrice(catalog, ROBINHOOD_CAIP2, { relayerMinUsd: robinhoodRelayerMinPriceUsd() }) }] : [],
        onReadings: robinhoodOrder ? (readings) => robinhoodOrder.update(readings) : null,
      }).catch((e) => console.warn(`WARNING: facilitator gas check did not start (${String(e?.message || e).slice(0, 120)})`));
    }
  }
  // Ink (chain 57073 / USDC) settles through the operator's ordered
  // INK_FACILITATOR_URL list, wired exactly like Robinhood's (boot choice,
  // listed settle fallbacks, graceful refusals passed on, gas runway). The
  // chosen client routes Ink only, and no other routing client may list Ink,
  // so the operator's order is the only one. Same drop-don't-break safety: no
  // URL, no Ink (enabledNetworks already leaves it unconfigured; this guard
  // covers an `ink` primary). INK_RELAYER_KEY adds our own relayer as the LAST
  // fallback, after every listed one: reached only by a refusal that moved
  // nothing (pre-broadcast, a reverted transfer, a known nothing-sent node
  // refusal). No gas order and no outage read on Ink: an ambiguous listed
  // failure still stops as a 402, so the listed facilitator stays primary.
  const inkFallbacks = [];
  let inkOwnRelayer = null;
  const inkEnabled = evmCaip2.includes(INK_CAIP2) && INK_FACILITATOR_URLS.length > 0;
  if (evmCaip2.includes(INK_CAIP2) && !inkEnabled) {
    console.warn("WARNING: PAYMENT_NETWORKS enables `ink` but INK_FACILITATOR_URL is unset - dropping Ink from the offered networks (other chains unaffected). Set INK_FACILITATOR_URL to enable it.");
    evmCaip2 = evmCaip2.filter((c) => c !== INK_CAIP2);
  }
  if (inkEnabled) {
    const listed = await chooseListedPrimary({ caip2: INK_CAIP2, chain: "Ink", urls: INK_FACILITATOR_URLS, publicIndexChain: "ink", exclusive: true });
    addFacilitator(`Ink (${listed.primaryUrl})`, listed.primary);
    console.log(`Ink: settling USDC (${TIER1_USDC[INK_CAIP2].asset}) via facilitator ${listed.primaryUrl}`);
    wireListedFallbacks({ caip2: INK_CAIP2, chain: "Ink", label: "Ink", listName: "Ink's", recheckMs: ROBINHOOD_FALLBACK_RECHECK_MS, fallbacks: inkFallbacks }, listed);
    if (inkRelayerKeySafe()) {
      try {
        const { createOwnRelayerClient } = await import("./robinhood-relayer.js");
        const { evmRpcFor } = await import("./evm-rpcs.js");
        const client = withOwnRefusalMemo(createOwnRelayerClient({ key: inkRelayerKeySafe(), network: INK_CAIP2, asset: TIER1_USDC[INK_CAIP2].asset, payTo: walletAddress, rpcUrl: evmRpcFor(INK_CAIP2) }));
        inkOwnRelayer = { name: client.name, client, url: null, revertRetry: true, confirmed: true, own: true };
        console.log(`Ink: own relayer ${client.address} enabled as the last settle fallback (our sales only, priced at least $${inkRelayerMinPriceUsd()}; pays gas only when the listed facilitators refuse with nothing sent)`);
      } catch (e) {
        console.warn(`WARNING: own Ink relayer not enabled (${String(e?.message || e).slice(0, 120)})`);
      }
    }
    if (process.env.X402_SYNC_ON_START !== "false" && !/^off$/i.test(String(process.env.FACILITATOR_GAS_CHECK || "").trim())) {
      startFacilitatorGasCheck({
        network: INK_CAIP2,
        urls: () => gasCheckUrls(listed.primaryUrl, inkFallbacks),
        // No outage read on Ink: a dry listed facilitator's ambiguous answer
        // never reaches our relayer, so its empty wallet is never covered.
        ownSigners: inkOwnRelayer ? [{ label: inkOwnRelayer.name, signer: inkOwnRelayer.client.address, followsAmbiguous: false, coversLowestPrice: () => ownRelayerCoversLowestPrice(catalog, INK_CAIP2, { relayerMinUsd: inkRelayerMinPriceUsd() }) }] : [],
      }).catch((e) => console.warn(`WARNING: facilitator gas check did not start (${String(e?.message || e).slice(0, 120)})`));
    }
  }
  // Monad (chain 143 / USDC) settles through its dedicated facilitator, added
  // only when `monad` is enabled — PayAI/CDP can't settle eip155:143, so without
  // this client an offered Monad accept would make EVERY 402 throw. It advertises
  // only Monad, so it wins that route without disturbing the other rails. Same
  // safety as Robinhood: if the URL is emptied, drop Monad from the offered
  // networks rather than break all payments.
  const monadEnabled = evmCaip2.includes(MONAD_CAIP2) && !!MONAD_FACILITATOR_URL;
  if (evmCaip2.includes(MONAD_CAIP2) && !MONAD_FACILITATOR_URL) {
    console.warn(
      "WARNING: PAYMENT_NETWORKS enables `monad` but MONAD_FACILITATOR_URL is empty - " +
        "dropping Monad from the offered networks (other chains unaffected)."
    );
    evmCaip2 = evmCaip2.filter((c) => c !== MONAD_CAIP2);
  }
  if (monadEnabled) {
    addFacilitator(`Monad (${MONAD_FACILITATOR_URL})`, new FacilitatorClient({ url: MONAD_FACILITATOR_URL }));
    console.log(`Monad: settling USDC via facilitator ${MONAD_FACILITATOR_URL}`);
  }
  class NetworkFilteredFacilitatorClient extends FacilitatorClient {
    constructor(cfg, networks) { super(cfg); this._only = new Set(networks); }
    async getSupported() {
      const s = await super.getSupported();
      return { ...s, kinds: (s.kinds || []).filter((k) => this._only.has(k.network)) };
    }
  }
  // Solvador as Celo's PRIMARY (SOLVADOR_CELO_PRIMARY=on, SOLVADOR_KEY set):
  // a Celo-only Solvador client registered ahead of the Celo facilitator, so it
  // wins the Celo route (the first registered facilitator wins a network); the
  // Celo facilitator stays registered and becomes Celo's settle fallback.
  // Removing the variable restores the old order. Fee-charging-primary rule:
  // pair it with a NETWORK_PRICE_PREMIUMS entry for eip155:42220.
  const solvadorCeloPrimary = /^(1|true|yes|on)$/i.test((process.env.SOLVADOR_CELO_PRIMARY || "").trim())
    && evmCaip2.includes(CELO_CAIP2) && !!process.env.SOLVADOR_KEY;
  let solvadorCeloClient = null;
  if (solvadorCeloPrimary) {
    const solvadorAuth = { "X-API-Key": process.env.SOLVADOR_KEY };
    solvadorCeloClient = addFacilitator("Solvador (Celo primary)", new NetworkFilteredFacilitatorClient({
      url: process.env.SOLVADOR_FACILITATOR_URL || "https://api.solvador.com",
      createAuthHeaders: async () => ({ verify: solvadorAuth, settle: solvadorAuth, supported: solvadorAuth }),
    }, [CELO_CAIP2]));
    console.log("Celo: Solvador is primary; the Celo facilitator is its settle fallback");
  }
  // Celo (chain 42220 / USDC) settles through the Celo-operated facilitator,
  // added only when `celo` is enabled — PayAI/CDP don't advertise
  // eip155:42220, so without this client an offered Celo accept would make
  // EVERY 402 throw. It advertises only Celo, so it wins that route without
  // disturbing the other rails. Same safety as Monad/Robinhood: if the URL or
  // API key is missing, drop Celo from the offered networks rather than break
  // payments — the key gate matters because verify is keyless but settle 401s
  // without it, so a keyless Celo offer verifies fine and then bounces every
  // buyer at settlement (never charged, but a dead rail dressed up as live).
  const celoEnabled = evmCaip2.includes(CELO_CAIP2) && !!CELO_FACILITATOR_URL && !!CELO_FACILITATOR_KEY;
  let celoClient = null;
  if (evmCaip2.includes(CELO_CAIP2) && !celoEnabled && !solvadorCeloPrimary) {
    console.warn(
      "WARNING: PAYMENT_NETWORKS enables `celo` but " +
        (CELO_FACILITATOR_URL ? "CELO_FACILITATOR_KEY is unset - the facilitator's /settle requires an " +
          "X-API-Key (free: sign a no-gas message at https://x402.celo.org)" : "CELO_FACILITATOR_URL is empty") +
        " - dropping Celo from the offered networks (other chains unaffected)."
    );
    evmCaip2 = evmCaip2.filter((c) => c !== CELO_CAIP2);
  }
  if (celoEnabled) {
    const celoAuthHeaders = { "X-API-Key": CELO_FACILITATOR_KEY };
    celoClient = addFacilitator(`Celo (${CELO_FACILITATOR_URL})`, new FacilitatorClient({
      url: CELO_FACILITATOR_URL,
      createAuthHeaders: async () => ({ verify: celoAuthHeaders, settle: celoAuthHeaders, supported: celoAuthHeaders }),
    }));
    console.log(`Celo: settling USDC (${CELO_USDC.asset}) via facilitator ${CELO_FACILITATOR_URL}`);
  }
  // Arc (chain 5042 / USDC) settles through Circle's facilitator only. The
  // client is Arc-only by construction (its getSupported returns just the Arc
  // exact kind, so it cannot win Base or Polygon, which Circle also lists),
  // reduces every upstream error to a status and a reason code, and is never
  // registered with the facilitator diagnostics (it exposes no `url`). Same
  // drop-don't-break safety as Celo: no key, no Arc. And Arc FAILS CLOSED on
  // its own probe below: unlike the other rails it is never offered on the
  // all-probes-failed fail-open path, or when the boot probe is skipped.
  let circleClient = null;
  // A settlement Circle leaves pending past the client's window is booked
  // by paymentId and resolved by a leased reconcile pass (src/circle-pending.js).
  // One book for the Arc rail and the Base/Polygon settle fallback.
  const book = async () => {
    if (circlePendingBook) return circlePendingBook;
    const { createCirclePendingBook } = await import("./circle-pending.js");
    const { saleByTxFresh } = await import("./sales-ledger.js");
    const { txServedElsewhere } = await import("./settlement-claims.js");
    // Served after all: a sale recorded for the tx, or a request holding its
    // settlement claim. Checking also takes the claim, so nothing can serve
    // that tx after it is booked owed.
    circlePendingBook = createCirclePendingBook({
      wasServed: async ({ tx, network, paymentId }) =>
        !!(await saleByTxFresh(tx).catch(() => null)) || (await txServedElsewhere(network, tx, `circle-pending:${paymentId}`)),
    });
    return circlePendingBook;
  };
  const bookPending = async (entry) => (await book()).book(entry);
  if (evmCaip2.includes(ARC_CAIP2)) {
    // Circle lists Arc `upto` to this server only when X402_UPTO_NETWORKS
    // names eip155:5042 itself; otherwise its answer is exact only, as before.
    circleClient = circleClientFromEnv(process.env, { onPending: bookPending, upto: uptoListedByName(ARC_CAIP2) });
    if (!circleClient) {
      console.warn(
        "WARNING: PAYMENT_NETWORKS enables `arc` but CIRCLE_FACILITATOR_API_KEY is unset - " +
          "dropping Arc from the offered networks (other chains unaffected)."
      );
      evmCaip2 = evmCaip2.filter((c) => c !== ARC_CAIP2);
    } else {
      addFacilitator(CIRCLE_LABEL, circleClient);
      console.log(`Arc: settling USDC (${ARC_USDC.asset}) via Circle's facilitator`);
    }
  }
  // Solvador — settle-FALLBACK for existing rails, deliberately NOT in
  // facilitatorClients as a general client: it advertises Base (which must
  // stay on CDP for Bazaar indexing) and most of our other rails, so an
  // unfiltered client would contend for primary routes. Its fallback value is
  // redundancy: the only second facilitator that can settle Celo, Monad and
  // Robinhood. Env-gated on SOLVADOR_KEY (dashboard.solvador.com,
  // pay-as-you-go past a free tier). Used by
  // registerFacilitatorFailureHooks below when PAYMENT_SETTLE_FALLBACK is on.
  let solvadorClient = null;
  if (process.env.SOLVADOR_KEY) {
    const solvadorAuth = { "X-API-Key": process.env.SOLVADOR_KEY };
    solvadorClient = new FacilitatorClient({
      url: process.env.SOLVADOR_FACILITATOR_URL || "https://api.solvador.com",
      createAuthHeaders: async () => ({ verify: solvadorAuth, settle: solvadorAuth, supported: solvadorAuth }),
    });
    // Counted per host by the failure monitor like every facilitator.
    registerFacilitatorUpstream(process.env.SOLVADOR_FACILITATOR_URL || "https://api.solvador.com");
  }
  // The stablecoin issuer's facilitator as the LAST settle fallback on Base
  // and Polygon (CIRCLE_FACILITATOR_EVM_FALLBACK=on with the Arc key; off by
  // default). Never in facilitatorClients: it never verifies, never wins a
  // route, and CDP stays first-tried on every chain it advertises. It is
  // reached only through the settle-fallback chain below, after the primary
  // and every earlier fallback refused before broadcasting. Same client as
  // Arc: errors reduced to a status and a reason code, exact USDC only (an
  // upto payment is refused before anything is sent), a local signature
  // check under the chain's own domain, and fail closed: a network is tried
  // only once that facilitator's /supported has listed exact for it.
  const circleEvmWanted = CIRCLE_EVM_FALLBACK_NETWORKS.filter((c) => evmCaip2.includes(c));
  const circleEvm = circleEvmWanted.length ? circleEvmFallbackFromEnv(process.env, { networks: circleEvmWanted, onPending: bookPending }) : null;
  const circleEvmConfirmed = new Set();
  if (circleEvmFallbackEnabled() && !circleEvm) {
    console.warn(`WARNING: CIRCLE_FACILITATOR_EVM_FALLBACK=on but ${circleKeyConfigured() ? "neither Base nor Polygon is offered" : "CIRCLE_FACILITATOR_API_KEY is unset"} - the Base/Polygon settle fallback is off`);
  }
  if (circleEvm) {
    circleEvmSupportedWatch({
      client: circleEvm, wanted: circleEvmWanted, confirmed: circleEvmConfirmed,
      refreshMs: Number(process.env.CIRCLE_EVM_SUPPORTED_REFRESH_MS) > 0 ? Number(process.env.CIRCLE_EVM_SUPPORTED_REFRESH_MS) : 10 * 60_000,
      retryMs: ROBINHOOD_FALLBACK_RECHECK_MS,
    }).start();
    if (!/^(1|true|yes|on)$/i.test((process.env.PAYMENT_SETTLE_FALLBACK || "").trim())) {
      console.warn(`WARNING: CIRCLE_FACILITATOR_EVM_FALLBACK=on has no effect while PAYMENT_SETTLE_FALLBACK is off`);
    }
  }
  // Pending settlements on any of those networks are reconciled by one leased
  // pass, read through a status-only client that accepts each one's network.
  if ((circleClient || circleEvm) && process.env.X402_SYNC_ON_START !== "false") {
    const { leased } = await import("./state-db.js");
    const { RECONCILE_LEASE_MS } = await import("./circle-pending.js");
    const statusProfiles = [...(circleClient ? [ARC_PROFILE] : []), ...CIRCLE_EVM_FALLBACK_PROFILES.filter((p) => circleEvm && circleEvm.networks.includes(p.caip2))];
    const client = circleClientFromEnv(process.env, { profiles: statusProfiles });
    void book();
    const tick = leased("circle-pending-reconcile", { ttlMs: RECONCILE_LEASE_MS }, async () => {
      const b = await book();
      await b.ready;
      // The shared store, not this process's memory: another replica may
      // hold every entry.
      await b.refresh();
      if (!b.list().length) return null;
      const r = await b.reconcile({ status: circlePendingStatusReader(client, () => b.list()) });
      if (r.owed || r.failed || r.served || r.unresolved || r.errors) console.warn(`[circle] pending reconcile: ${r.owed} booked owed, ${r.served} served after all, ${r.failed} failed (nothing owed), ${r.unresolved} unresolved, ${r.errors} errored, ${r.pending + r.unreadable} still pending`);
      return r;
    });
    const t = setInterval(() => { tick().catch(() => {}); }, Number(process.env.CIRCLE_PENDING_RECONCILE_MS) > 0 ? Number(process.env.CIRCLE_PENDING_RECONCILE_MS) : 10 * 60_000);
    if (typeof t.unref === "function") t.unref();
  }
  // Solvador as PRIMARY, network-filtered. For chains where Solvador is our
  // ONLY facilitator (Optimism today; Unichain/World Chain/Linea are the
  // same shape when funded), a dedicated client advertises JUST that chain —
  // getSupported is filtered so it can never win a route CDP/PayAI own. Same
  // drop-don't-break safety as Monad/Celo/Robinhood: enabling the network
  // without SOLVADOR_KEY drops it from the offer with a loud warning, because
  // an offered accept no facilitator can settle would 500 every 402.
  // Fee-charging-primary rule: every chain routed here must carry a
  // NETWORK_PRICE_PREMIUMS entry so the settlement fee is priced into
  // that chain's accepts quote, never eaten silently.
  const SOLVADOR_PRIMARY_CAIP2 = ["eip155:10"];
  const solvadorPrimaryWanted = SOLVADOR_PRIMARY_CAIP2.filter((c) => evmCaip2.includes(c));
  if (solvadorPrimaryWanted.length && !process.env.SOLVADOR_KEY) {
    console.warn(
      `WARNING: PAYMENT_NETWORKS enables ${solvadorPrimaryWanted.join(", ")} but SOLVADOR_KEY is unset - ` +
        "Solvador is the only facilitator settling these chains (keyed: dashboard.solvador.com). " +
        "Dropping them from the offered networks (other chains unaffected)."
    );
    evmCaip2 = evmCaip2.filter((c) => !solvadorPrimaryWanted.includes(c));
  } else if (solvadorPrimaryWanted.length) {
    const solvadorAuth = { "X-API-Key": process.env.SOLVADOR_KEY };
    addFacilitator("Solvador (primary)", new NetworkFilteredFacilitatorClient({
      url: process.env.SOLVADOR_FACILITATOR_URL || "https://api.solvador.com",
      createAuthHeaders: async () => ({ verify: solvadorAuth, settle: solvadorAuth, supported: solvadorAuth }),
    }, solvadorPrimaryWanted));
    console.log(`Solvador (primary, filtered): settling USDC on ${solvadorPrimaryWanted.join(", ")}`);
  }
  // Stellar — settlement via an x402 facilitator on pubnet. STELLAR_FACILITATOR_URL
  // defaults to the public OpenZeppelin endpoint (code default only) BUT PRODUCTION
  // OVERRIDES THIS to our own self-hosted facilitator (facilitator/, deployed as
  // the agent402-facilitator Railway service - see facilitator/README.md) as of
  // 2026-08-13; check the live Railway variable before assuming which one is in
  // use. STELLAR_FACILITATOR_KEY is a Bearer token either way — for OpenZeppelin,
  // generated at https://channels.openzeppelin.com/gen; for our own facilitator,
  // its own FACILITATOR_AUTH_TOKEN. Without the key, the facilitator returns 401
  // on /supported and the scheme registration is skipped (same graceful-degrade
  // as Solana).
  // The CLIENT is constructed here, with the other facilitators, so the boot
  // /supported probe below sees the complete set; the scheme registers further
  // down, once the resource server exists, and only for surviving networks.
  const stellarFacilitatorUrl = (process.env.STELLAR_FACILITATOR_URL || "https://channels.openzeppelin.com/x402").trim();
  const stellarFacilitatorKey = (process.env.STELLAR_FACILITATOR_KEY || "").trim();
  const stellarWallet = (process.env.STELLAR_WALLET_ADDRESS || "").trim();
  const stellarEnabled = !!(stellarCaip2.length && stellarWallet && stellarFacilitatorKey);
  // A settle failure on Stellar is not the last word - ask the chain.
  //
  // Stellar closes a ledger about every 5s and the channel service answers
  // before that, so `settle_channel_service_failed` is routinely returned for a
  // transfer that then confirms. @x402/express reacts by discarding the
  // already-computed response body and returning 402, which means the buyer is
  // CHARGED and told they were not. The handler had already run: we did the
  // work, took the money, and threw the answer away. Measured 2026-08-03 on ten
  // consecutive canary runs, deterministic because it is a race nobody can win.
  //
  // So on failure we ask Horizon whether THIS payment landed: a settle the
  // chain confirms is matched to the payment it signed, by asset, amount and
  // transaction (confirmStellarPayment: the request's own signed transfer and
  // authorization entry, at least the price in the advertised token contract,
  // to our payTo, and each confirmed transaction claimed once across
  // replicas). This is verification, never a re-settle: nothing new is
  // broadcast, so it cannot double-charge. Any error, timeout or shape it does
  // not understand returns null, leaving the original failure exactly as it
  // was - the only unsafe direction is claiming a payment that did not occur.
  // Plus a FALLBACK facilitator (2026-08-26): when the primary fails and the
  // transfer is NOT on-chain, the same signed payload is re-submitted through
  // it (settleWithStellarFallback, src/stellar-confirm.js - the decision is a
  // pure function so the test can drive every path). Configured by
  // STELLAR_FALLBACK_FACILITATOR_URL + _KEY (an OpenZeppelin /gen token); it is
  // NOT in facilitatorClients, so @x402 never tries it as a peer and the boot
  // /supported guard does not reason about it - it is probed separately, loud
  // but non-fatal.
  const stellarFallbackUrl = (process.env.STELLAR_FALLBACK_FACILITATOR_URL || "").trim();
  const stellarFallbackKey = (process.env.STELLAR_FALLBACK_FACILITATOR_KEY || "").trim();
  const stellarFallbackClient = stellarFallbackUrl && stellarFallbackKey && stellarFallbackUrl !== stellarFacilitatorUrl
    ? new FacilitatorClient({ url: stellarFallbackUrl, createAuthHeaders: async () => { const h = { Authorization: `Bearer ${stellarFallbackKey}` }; return { verify: h, settle: h, supported: h }; } })
    : null;
  // Our own facilitator signs with a key of ours (facilitator/): while
  // SIGNING_HALTED is set it is not asked (src/signing-halt.js). The fallback
  // is an outside party's, so a sale goes to it; with none, the payment is
  // refused at verify, before the run.
  const stellarHalted = () => signingHalted() && isOwnStellarFacilitator(stellarFacilitatorUrl);
  class StellarConfirmingFacilitatorClient extends FacilitatorClient {
    async verify(paymentPayload, paymentRequirements) {
      if (!stellarHalted()) return super.verify(paymentPayload, paymentRequirements);
      if (stellarFallbackClient) return stellarFallbackClient.verify(paymentPayload, paymentRequirements);
      return { isValid: false, invalidReason: "signing_halted", invalidMessage: "outbound signing is halted on this server" };
    }

    async settle(paymentPayload, paymentRequirements) {
      const startedAt = Date.now() - 5_000;   // skew allowance for Horizon clocks
      const payTo = paymentRequirements?.payTo || stellarWallet;
      const network = paymentRequirements?.network || "stellar:pubnet";
      // One holder per settle: a transaction this request confirms or settles
      // is claimed for it (src/settlement-claims.js), so no other request can
      // be confirmed by the same transaction.
      const holder = `stellar-settle:${randomUUID()}`;
      const claimTx = async (tx) => !(await txServedElsewhere(network, tx, holder));
      // The payer screen before any submission (src/own-settler-screen.js):
      // the primary may be our own facilitator. A listed payer is refused
      // with nothing sent, final (src/settle-compliance.js).
      return screenStellarBeforeSettle({
        paymentPayload, requirements: { ...paymentRequirements, payTo }, network,
        submit: () => this.#settleScreened(paymentPayload, paymentRequirements, { payTo, network, startedAt, claimTx }),
      });
    }

    async #settleScreened(paymentPayload, paymentRequirements, { payTo, network, startedAt, claimTx }) {
      const res = await settleWithStellarFallback({
        primary: async () => (stellarHalted()
          ? { success: false, errorReason: "signing_halted", errorMessage: "outbound signing is halted on this server", transaction: "", network }
          : super.settle(paymentPayload, paymentRequirements)),
        fallback: stellarFallbackClient ? () => stellarFallbackClient.settle(paymentPayload, paymentRequirements) : null,
        // The payment is read from this request's own signed payload, never
        // from the facilitator's failure; a hash the facilitator named is only
        // a candidate that must carry that signed payment.
        confirm: async ({ txHash }) => confirmStellarPayment({
          signed: await stellarSignedPaymentOf(paymentPayload, { ...paymentRequirements, payTo }),
          txHash, sinceMs: startedAt, claimTx,
        }),
      });
      // A settled transaction is claimed for this request too, so a later
      // confirmation cannot reuse it for another; one another request
      // already serves (a resend that confirmed it first) answers this one
      // as a failed settle, never a second answer for one payment
      // (ownSettledStellarTx). The per-entry authorization claim taken
      // before settle (src/settlement-claims.js) keeps a resend from
      // reaching here while this request holds the payment.
      const owned = await ownSettledStellarTx(res, { network, claimTx });
      if (owned !== res) return owned;
      // A thrown primary that the chain later confirmed comes back as a bare
      // success object; give it the wire shape @x402 expects.
      if (res && res.success === true && !res.network) return { ...res, network };
      return res;
    }
  }
  if (stellarEnabled) {
    const stellarAuthHeaders = { Authorization: `Bearer ${stellarFacilitatorKey}` };
    addFacilitator(`Stellar (${stellarFacilitatorUrl})`, new StellarConfirmingFacilitatorClient({
      url: stellarFacilitatorUrl,
      createAuthHeaders: async () => ({ verify: stellarAuthHeaders, settle: stellarAuthHeaders, supported: stellarAuthHeaders }),
    }));
    console.log(`Stellar: settling USDC via facilitator ${stellarFacilitatorUrl} → ${stellarWallet}${stellarFallbackClient ? ` (fallback on pre-broadcast failure: ${stellarFallbackUrl})` : ""}`);
    if (stellarFallbackClient && process.env.X402_SYNC_ON_START !== "false") {
      // Loud, non-fatal: a fallback that cannot answer /supported would only
      // fail at the moment it is needed, which is the worst time to learn it.
      stellarFallbackClient.getSupported().then((s) => {
        const okKind = (s?.kinds || []).some((k) => String(k?.scheme) === "exact" && String(k?.network || "").startsWith("stellar:"));
        if (!okKind) console.warn(`WARNING: Stellar fallback facilitator ${stellarFallbackUrl} does not advertise exact on stellar - it will not be able to settle`);
      }).catch((e) => console.warn(`WARNING: Stellar fallback facilitator ${stellarFallbackUrl} unreachable at boot (${String(e?.message || e).slice(0, 120)})`));
    }
  } else if (stellarCaip2.length && !stellarWallet) {
    console.warn(
      "WARNING: PAYMENT_NETWORKS enables `stellar` but STELLAR_WALLET_ADDRESS is unset - " +
        "the Stellar payment option will be OMITTED from every 402. Set STELLAR_WALLET_ADDRESS " +
        "(Stellar public key, G...) to accept USDC on Stellar."
    );
  } else if (stellarCaip2.length && !stellarFacilitatorKey) {
    console.warn(
      "WARNING: PAYMENT_NETWORKS enables `stellar` but STELLAR_FACILITATOR_KEY is unset - " +
        "the OpenZeppelin facilitator requires a Bearer token. Generate one at " +
        "https://channels.openzeppelin.com/gen (GitHub OAuth). Stellar will be OMITTED until set."
    );
  }
  // Algorand — settlement via the GoPlausible-operated x402 facilitator on
  // mainnet. ALGORAND_FACILITATOR_URL defaults to the public GoPlausible
  // endpoint; its /supported is keyless (verified 2026-07-10), so no bearer
  // token is required here (unlike Stellar). NOTE the reserve quirk: the
  // payTo wallet must have opted in to ASA 31566704 (USDC) or on-chain
  // settlement fails even though verify() looks fine. Client constructed
  // here for the probe, scheme registered below — same split as Stellar.
  const algorandFacilitatorUrl = (process.env.ALGORAND_FACILITATOR_URL || "https://facilitator.goplausible.xyz").trim();
  const algorandWallet = (process.env.ALGORAND_WALLET_ADDRESS || "").trim();
  const algorandEnabled = !!(avmCaip2.length && algorandWallet);
  if (algorandEnabled) {
    addFacilitator(`Algorand (${algorandFacilitatorUrl})`, new FacilitatorClient({ url: algorandFacilitatorUrl }));
    console.log(`Algorand: settling USDC via facilitator ${algorandFacilitatorUrl} → ${algorandWallet}`);
  } else if (avmCaip2.length && !algorandWallet) {
    console.warn(
      "WARNING: PAYMENT_NETWORKS enables `algorand` but ALGORAND_WALLET_ADDRESS is unset - " +
        "the Algorand payment option will be OMITTED from every 402. Set ALGORAND_WALLET_ADDRESS " +
        "(Algorand public key) to accept USDC on Algorand - and make sure that wallet has opted " +
        "in to ASA 31566704 (USDC), or settlement will fail on-chain even though the payment verifies."
    );
  }

  // ---- Boot-time /supported guard (2026-08-01 incident) -------------------
  //
  // The drop-don't-break guards above only cover MISCONFIGURATION: a missing
  // key or URL. They cannot see an OUTAGE. A facilitator that is configured
  // but failing /supported never delivers its kinds to the resource server's
  // initialize() — which merely WARNS and moves on — and @x402's route
  // validation then rejects, per request and as a 500, every route whose
  // accepts advertise the missing (scheme, network) pair. Every catalog route
  // advertises every offered network, so ONE dead facilitator takes EVERY
  // paid route down. Measured live 2026-08-01: api.x402.celo.org 500ing
  // /supported → "RouteConfigurationError … does not support scheme exact on
  // eip155:42220" on all paid routes from the 12:28Z boot until the rail was
  // dropped by hand ~4h later. Free surfaces stayed up; paid revenue was $0.
  //
  // So: read every client's /supported at boot (up to three tries inside a
  // bound no longer than the boot held before, src/boot-supported-read.js, so
  // one slow answer of ours does not drop a healthy rail), and drop any
  // offered network that no REACHABLE facilitator advertises `exact` on, with
  // the same loud warning shape as the misconfiguration guards and a reason
  // word on /api/rails (probe-timeout, read-failed, not-advertised). A rail dropped while a read had
  // FAILED is read again in the background and rejoins the offer when its
  // facilitator lists it (src/rail-recheck.js, restoreRail below); one
  // dropped when every facilitator answered returns on the next boot where
  // one lists it.
  //
  // FAIL-OPEN when EVERY probe fails: that shape is indistinguishable from
  // our own egress being broken, and dropping all rails on a local blip would
  // turn a transient into a self-inflicted total offer wipe. Prior behavior
  // (paid routes 500 until a facilitator is reachable, free tier unaffected)
  // is the safer floor there — the guard only acts when at least one
  // facilitator answering proves our side of the network works.
  //
  // X402_SUPPORTED_GUARD=off restores prior behavior outright (operator
  // escape hatch); the probe is skipped under X402_SYNC_ON_START=false for
  // the same reason that flag exists — offline tests with no facilitator.
  const syncOnStart = process.env.X402_SYNC_ON_START !== "false";
  const supportedGuardOn =
    syncOnStart && String(process.env.X402_SUPPORTED_GUARD || "").toLowerCase() !== "off";
  // The networks as configured, before the probe drops any: the order a
  // restored rail rejoins the offer in, and what the pieces that must exist
  // for a rail restored later (its scheme's gates and hooks) are keyed on.
  const configuredRails = { evm: [...evmCaip2], svm: [...svmCaip2], stellar: [...stellarCaip2], avm: [...avmCaip2] };
  // Facilitators whose boot /supported read failed, and the networks dropped
  // while one had: read again in the background (src/rail-recheck.js). A
  // network dropped when every facilitator ANSWERED is not listed, and stays
  // dropped.
  const failedReads = [];
  const droppedOnFailedRead = [];
  railDropWords = new Map();
  gatewayBatchedStatus = null;
  const recheck = railRecheckSettings();
  // Every boot read starts now and runs at once: the exact guard's read of
  // each facilitator (Circle's is Arc's read), and the Circle Gateway
  // batched read. Each gets up to three tries inside one bound that is never
  // longer than the boot held before for this configuration
  // (src/boot-supported-read.js).
  const gatewayOn = gatewayNanopaymentsEnabled();
  const gatewayConfigured = gatewayOn ? gatewayNanopaymentNetworks() : [];
  const gatewayWantedAtBoot = gatewayConfigured.filter((c) => evmCaip2.includes(c));
  const bootRead = bootReadSettings(process.env, { extraReads: (circleClient && syncOnStart ? 1 : 0) + (gatewayWantedAtBoot.length && syncOnStart ? 1 : 0) });
  const bootDeadline = Date.now() + bootRead.budgetMs;
  const readAtBoot = (client, extra = {}) => readSupportedAtBoot({
    read: () => client.getSupported(),
    readFresh: typeof client.__a402FreshSupported === "function" ? () => client.__a402FreshSupported() : () => client.getSupported(),
    tryMs: bootRead.tryMs, tries: bootRead.tries, gapsMs: bootRead.gapsMs, minTryMs: bootRead.minTryMs, deadline: bootDeadline, ...extra,
  });
  // The batched option's client and its read, started before the guard
  // waits (the networks it may offer are narrowed to the final plain offer
  // below; a kind for a network the guard drops is never offered).
  let gatewayClient = null;
  let gatewayRead = null;
  if (gatewayOn) {
    // Each entry carries the catalog slug of the route it paid for, read
    // from the request's method and path, so a debt it becomes is booked
    // under that slug (the resolver falls back to the path for a route the
    // catalog does not list).
    const slugForResource = (resource) => {
      const def = typeof resource === "string" && catalog && Object.prototype.hasOwnProperty.call(catalog, resource) ? catalog[resource] : null;
      return typeof def?.slug === "string" ? def.slug : null;
    };
    const bookPending = async (entry) => (await gatewayPendingBook()).book({ ...entry, slug: slugForResource(entry.resource) });
    gatewayClient = new GatewayNanopaymentsClient({ networks: gatewayWantedAtBoot, onPending: bookPending });
    if (gatewayWantedAtBoot.length && syncOnStart) gatewayRead = readAtBoot(gatewayClient);
  }
  // Per facilitator (same index as facilitatorClients): the guard's read.
  let probedReads = null;
  if (supportedGuardOn && facilitatorClients.length) {
    probedReads = await Promise.all(facilitatorClients.map((c) => readAtBoot(c)));
    probedReads.forEach((r, i) => {
      if (r.supported) return;
      const label = facilitatorLabels[i] || `#${i}`;
      console.warn(
        `WARNING: facilitator ${label} ${r.reason === "probe-timeout" ? `gave no /supported answer within our ${Math.round(bootRead.tryMs / 1000)} s limit` : "failed /supported"} at boot after ${r.tries} ${r.tries === 1 ? "try" : "tries"} ` +
          `(${r.reason}${r.error ? `: ${String(r.error?.message || r.error).slice(0, 120)}` : ""}) - networks only it advertises will be ` +
          "dropped from the offer so the rest keep serving."
      );
    });
    const probed = probedReads.map((r) => (r.supported ? (Array.isArray(r.supported?.kinds) ? r.supported.kinds : []) : null));
    if (probed.every((kinds) => kinds === null)) {
      console.error(
        "ERROR: EVERY facilitator failed /supported at boot - REFUSING to filter the offer " +
          "(indistinguishable from our own egress being down; dropping all rails would make a " +
          "transient self-inflicted). Paid routes will answer 500 until a facilitator is " +
          "reachable; the free tier is unaffected."
      );
    } else {
      // Public answer to "who settles this rail": the FIRST client in
      // facilitatorClients order whose probed kinds carry exact on the network
      // (@x402 tries clients in that order), by its boot label only (no URLs,
      // no keys). Read by the manifest at request time; empty until the probe
      // has run. An outside reviewer could not name a facilitator from any
      // machine surface (2026-09-18).
      facilitatorFirstTriedByNetwork = new Map();
      probed.forEach((kinds, i) => {
        for (const k of kinds || []) {
          if (String(k?.scheme || "").toLowerCase() === "exact" && k?.network && !facilitatorFirstTriedByNetwork.has(String(k.network))) {
            facilitatorFirstTriedByNetwork.set(String(k.network), (facilitatorLabelOfs[i] ? facilitatorLabelOfs[i](String(k.network)) : facilitatorLabels[i]) || `#${i}`);
          }
        }
      });
      const advertisedExact = new Set();
      for (const kinds of probed) {
        for (const k of kinds || []) {
          if (String(k?.scheme || "").toLowerCase() === "exact" && k?.network) {
            advertisedExact.add(String(k.network));
          }
        }
      }
      probed.forEach((kinds, i) => { if (kinds === null) failedReads.push({ client: facilitatorClients[i], label: facilitatorLabels[i] || `#${i}` }); });
      // Why a dropped network is not offered: a facilitator whose read got
      // no answer within our limit may list it (probe-timeout), one whose
      // read failed may (read-failed); with every facilitator answering,
      // none lists it (not-advertised).
      const failedWords = probedReads.filter((r) => !r.supported).map((r) => r.reason);
      const dropWord = failedWords.includes("probe-timeout") ? "probe-timeout" : failedWords.length ? "read-failed" : "not-advertised";
      const reread = failedReads.length > 0 && recheck.enabled;
      const dropUnadvertised = (list) => {
        const dropped = list.filter((c) => !advertisedExact.has(c));
        if (dropped.length) {
          if (failedReads.length) pushAll(droppedOnFailedRead, dropped);
          for (const c of dropped) railDropWords.set(c, dropWord);
          console.warn(
            `WARNING: dropping ${dropped.join(", ")} from the offered networks (${dropWord}) - no reachable ` +
              "facilitator advertises `exact` settlement there (see /supported failures above). " +
              "Other chains are unaffected; " +
              (reread
                ? "the facilitators that did not answer are read again in the background, and a dropped rail one of them then lists rejoins the offer without a restart."
                : "a dropped rail returns on the next boot where its facilitator answers.")
          );
        }
        return list.filter((c) => advertisedExact.has(c));
      };
      evmCaip2 = dropUnadvertised(evmCaip2);
      svmCaip2 = dropUnadvertised(svmCaip2);
      stellarCaip2 = dropUnadvertised(stellarCaip2);
      avmCaip2 = dropUnadvertised(avmCaip2);
    }
  }
  // Arc fails CLOSED, on Circle's own answer. The guard above fails open when
  // every probe fails, and is skipped outright offline or with its escape
  // hatch; Arc is not offered on either path. It stays only when Circle's
  // /supported lists exact on eip155:5042 for Arc USDC: the guard's own read
  // of the Circle client when the guard ran (no second read), else a boot
  // read of its own. A malformed or failing /supported, no answer inside our
  // limit, or an answer without that kind drops Arc and nothing else.
  let arcDeliberatelyAbsent = false;
  if (circleClient) {
    let arcListed = false;
    let why = "boot probe skipped (X402_SYNC_ON_START=false)";
    if (syncOnStart) {
      const idx = facilitatorClients.indexOf(circleClient);
      const r = probedReads && idx >= 0 ? probedReads[idx] : await readAtBoot(circleClient);
      if (r.supported) {
        arcListed = (r.supported?.kinds || []).some((k) => k?.scheme === "exact" && k?.network === ARC_CAIP2);
        // Circle answered, and does not settle Arc for us: a rail this server
        // never offered is not an outage. One it offered on an earlier boot
        // and now cannot is (src/gated-rails.js history).
        if (!arcListed && !(await gatedRailWasOffered(ARC_CAIP2))) arcDeliberatelyAbsent = true;
        why = arcListed ? "" : "Circle's /supported does not list exact on eip155:5042";
        if (!arcListed) railDropWords.set(ARC_CAIP2, "not-advertised");
      } else {
        // Only our own reason code is printed (src/circle-facilitator.js).
        why = r.reason === "probe-timeout"
          ? `no answer from Circle's /supported within our ${Math.round(bootRead.tryMs / 1000)} s limit (probe-timeout)`
          : `Circle's /supported failed (${String(r.error?.reason || "error").slice(0, 40)}; read-failed)`;
        railDropWords.set(ARC_CAIP2, r.reason);
      }
    }
    if (!arcListed && evmCaip2.includes(ARC_CAIP2)) {
      console.warn(`WARNING: dropping ${ARC_CAIP2} (Arc) from the offered networks - ${why}. Other chains are unaffected.`);
      evmCaip2 = evmCaip2.filter((c) => c !== ARC_CAIP2);
    }
  }
  // BNB Chain fails CLOSED the same way, on PayAI's own answer: offered only
  // when its /supported lists exact on eip155:56. The guard above fails open
  // when every probe fails and is skipped offline, with its escape hatch and
  // on a single-network server (no PayAI client there).
  if (evmCaip2.includes(BNB_CAIP2)) {
    let why = bnbRailEnabled() ? "" : "BNB_RAIL is not on";
    if (!why && !payAiClient) why = `${BNB_FACILITATOR_LABEL} is not a facilitator of this server (a single-network PAYMENT_NETWORKS)`;
    if (!why && !syncOnStart) why = "boot probe skipped (X402_SYNC_ON_START=false)";
    if (!why) {
      const idx = facilitatorClients.indexOf(payAiClient);
      const r = probedReads && idx >= 0 ? probedReads[idx] : await readAtBoot(payAiClient);
      if (!r.supported) why = `${BNB_FACILITATOR_LABEL}'s /supported was not read (${r.reason})`;
      else if (!(r.supported.kinds || []).some((k) => k?.scheme === "exact" && k?.network === BNB_CAIP2)) why = `${BNB_FACILITATOR_LABEL}'s /supported does not list exact on ${BNB_CAIP2}`;
      if (why) railDropWords.set(BNB_CAIP2, r.supported ? "not-advertised" : r.reason);
    }
    if (why) {
      console.warn(`WARNING: dropping ${BNB_CAIP2} (BNB Chain) from the offered networks - ${why}. Other chains are unaffected.`);
      evmCaip2 = evmCaip2.filter((c) => c !== BNB_CAIP2);
    } else {
      console.log(`BNB Chain: settling ${bnbToken().symbol} (${bnbToken().asset}, ${bnbToken().decimals} decimals) via ${BNB_FACILITATOR_LABEL}`);
      if (bnbToken().notice) console.warn(`WARNING: BNB Chain offers ${bnbToken().symbol}: ${bnbToken().notice}.`);
    }
  }
  // The networks that may carry an accept beyond plain exact (upto, Gateway
  // batched, channels): never BNB Chain.
  const beyondExact = () => evmCaip2.filter((c) => c !== BNB_CAIP2);
  // The Circle Gateway batched option (GATEWAY_NANOPAYMENTS=on): a second
  // exact accept on the networks GATEWAY_NANOPAYMENT_NETWORKS names that are
  // in the plain offer above AND that Gateway's /v1/x402/supported lists at
  // boot. FAILS CLOSED on Gateway's own answer: an unreadable, malformed or
  // silent /supported, or a skipped boot probe, offers it nowhere, and the
  // plain accepts are untouched. The client is never a routing facilitator
  // (src/gateway-nanopayments.js installGatewayRouting hands it a batched
  // payment by scope), so it can never take a plain payment on any chain.
  // What it was asked for and what it offers are published on /api/rails
  // (gatewayBatchedStatus), so a dropped option reaches the heartbeat.
  let gatewayKinds = new Map();
  if (gatewayOn) {
    const configured = gatewayConfigured;
    const wanted = gatewayWantedAtBoot.filter((c) => beyondExact().includes(c));
    const skipped = configured.filter((c) => !evmCaip2.includes(c));
    if (skipped.length) console.warn(`[gateway] batched option not offered on ${skipped.join(", ")}: not in the plain offer`);
    let why = "boot probe skipped (X402_SYNC_ON_START=false)";
    let word = "probe-skipped";
    if (wanted.length && gatewayRead) {
      const r = await gatewayRead;
      if (r.supported) {
        const listed = new Map([...gatewayClient.kinds()].filter(([c]) => wanted.includes(c)));
        // A kind naming another USDC than our plain accept would be refused at
        // preflight on every payment: not offered, and read as not advertised.
        const otherAsset = [...listed].filter(([c, k]) => !gatewayKindAssetMatches(c, k)).map(([c]) => c);
        gatewayKinds = new Map([...listed].filter(([c]) => !otherAsset.includes(c)));
        const unlisted = wanted.filter((c) => !listed.has(c));
        why = [
          unlisted.length ? `Gateway's /supported does not list the batched kind on ${unlisted.join(", ")}` : "",
          otherAsset.length ? `Gateway's batched kind names another USDC than our accept on ${otherAsset.join(", ")}` : "",
        ].filter(Boolean).join("; ");
        word = "not-advertised";
      } else {
        // Only our own reason code is printed (src/gateway-nanopayments.js).
        why = r.reason === "probe-timeout"
          ? `no answer from Gateway's /supported within our ${Math.round(bootRead.tryMs / 1000)} s limit (probe-timeout)`
          : `Gateway's /supported failed (${String(r.error?.reason || "error").slice(0, 40)}; read-failed)`;
        word = r.reason;
      }
    } else if (!wanted.length) {
      why = "";
    }
    gatewayBatchedStatus = {
      configured,
      dropped: configured.filter((c) => !gatewayKinds.has(c)).map((c) => ({ network: c, reason: !evmCaip2.includes(c) ? "not-in-offer" : word })),
    };
    if (gatewayKinds.size) {
      console.log(`Circle Gateway batched option: offered on ${[...gatewayKinds.keys()].join(", ")} (gas-free for the buyer; settled off chain into the Gateway balance)`);
      if (syncOnStart && walletAddress) {
        startGatewayBalanceWatch(gatewayClient, { depositor: walletAddress, domains: [...gatewayKinds.keys()].map((c) => GATEWAY_DOMAINS[c]).filter((d) => Number.isInteger(d)) });
      }
    }
    if (why) console.warn(`WARNING: Circle Gateway batched option ${gatewayKinds.size ? "partly" : "not"} offered - ${why}. The plain accepts are unaffected.`);
  }
  setGatewayOffer(gatewayKinds);
  // The pending book and its resolver do not wait on the offer: loaded
  // whenever the option is on or a book may hold entries (a state database,
  // or the book's file), so entries booked before a switch-off, or on a
  // replica whose boot /supported read failed, are still resolved and the
  // gatewayPending word still reads them. The resolver runs under a lease,
  // so one replica ticks; its transfer read is keyless and needs no offer.
  // Sales and debts are looked up by transfer id in any case.
  const saleByTransferId = byTransferIdAnyCase(async (id) => (await import("./sales-ledger.js")).saleByTxFresh(id));
  const owedByTransferId = byTransferIdAnyCase(async (id) => (await import("./refund-ledger.js")).refundByEvidenceFresh(id));
  if (gatewayPendingBookWanted()) {
    const book = await gatewayPendingBook();
    const { recordRefundOwed } = await import("./refund-ledger.js");
    startGatewayPendingResolver({
      book, client: gatewayClient || new GatewayNanopaymentsClient({ networks: [] }), payTo: walletAddress || null,
      recordOwed: async (row) => recordRefundOwed({ ...row, tx: gatewayTransferId(row.tx) }),
      owedExists: async (tx) => !!(await owedByTransferId(tx)),
      wasServed: async ({ tx }) => !!(await saleByTransferId(tx)),
    });
  }
  // Which networks may offer `upto`. Two gates, both required:
  //   1. Operator opt-in — X402_UPTO_NETWORKS (CSV of CAIP-2 ids, or "all").
  //      Unset means the scheme is never registered and every 402 is
  //      byte-identical to today.
  //   2. A configured facilitator must ADVERTISE upto for that network at
  //      /supported. Advertising a scheme nobody can settle is worse than not
  //      offering it: the buyer signs, the settle fails, and they are refused a
  //      service they tried to pay for. @x402/core also refuses to BUILD a 402
  //      for an unadvertised pair, which turns every unpaid request into a 500
  //      (measured while building the trial test).
  const uptoWanted = String(process.env.X402_UPTO_NETWORKS || "").trim();
  let uptoCaip2 = [];
  const uptoExtensionsByNetwork = new Map();
  if (uptoWanted) {
    // "all" never adds Arc: Arc offers upto only when listed by name
    // (src/upto-gas-sponsoring.js UPTO_EXPLICIT_ONLY).
    const wanted = uptoNetworksWanted(process.env, beyondExact());
    // Ask each facilitator CLIENT, not its URL.
    //
    // The first version fetched `${url}/supported` directly, which bypasses
    // NetworkFilteredFacilitatorClient.getSupported() - the subclass that
    // exists so a fallback facilitator can only win the networks we actually
    // route to it. Solvador advertises upto on eleven chains while being
    // network-filtered to one, so the raw fetch credited it with ten it is
    // deliberately not routed for. Going through the client honours the same
    // filter the settle path uses, so the gate can only ever agree with where
    // payments will really go.
    const advertised = new Set();
    // Read in facilitatorClients order, so the first client that advertises
    // upto on a network (the one @x402/core routes it to) names the
    // extensions that network's settle can honor.
    const reads = await Promise.all(facilitatorClients.map(async (client) => {
      try { return await client.getSupported(); } catch { return null; /* a facilitator that cannot be reached advertises nothing */ }
    }));
    for (const [net, extensions] of uptoExtensionsOf(reads)) {
      uptoExtensionsByNetwork.set(net, extensions);
      advertised.add(net);
    }
    const claimed = wanted.filter((c) => advertised.has(c));

    // PROVE it, do not take its word. A facilitator advertising upto says
    // nothing about whether WE can price the asset on that chain: the scheme
    // needs a money override, and a missing one throws inside parsePrice while
    // the 402 is being built. Since one throwing option aborts the entire
    // accepts array, an unpriceable chain does not degrade - it 500s every paid
    // route on every chain. So each candidate is priced here, once, at boot,
    // and anything that throws is dropped with the same loud refusal.
    for (const caip2 of claimed) {
      // upto settles the usage under the quote, which can fall below a
      // chain's price floor: a floored network is never offered upto.
      if (NETWORK_FLOORS.has(caip2)) {
        console.warn(`x402 upto: REFUSING ${caip2}, it carries a price floor and upto could settle below it.`);
        continue;
      }
      // The metered settlement charges the usage under the quote without the
      // chain's settlement premium, so a premium network is never offered
      // upto either.
      if (NETWORK_PREMIUMS.get(caip2) > 0) {
        console.warn(`x402 upto: REFUSING ${caip2}, it carries a settlement premium and upto would settle without it.`);
        continue;
      }
      try {
        await withMoney(new UptoEvmScheme(), caip2).parsePrice(0.001, caip2);
        uptoCaip2.push(caip2);
      } catch (e) {
        console.warn(`x402 upto: REFUSING ${caip2} — cannot price it (${String(e?.message || e).slice(0, 120)}). Offering it would abort the whole accepts array and 500 every paid route.`);
      }
    }
    const refused = wanted.filter((c) => !uptoCaip2.includes(c));
    if (refused.length) {
      console.warn(`x402 upto: REFUSING to offer upto on ${refused.join(", ")} — not advertised by a facilitator we route through, or not priceable here.`);
    }
  }
  // Permit2 gas sponsorship on the metered upto accepts (X402_UPTO_GAS_SPONSORING,
  // default off): declared only when the facilitator that settles upto on
  // EVERY offered upto network advertises the key at /supported.
  const uptoGasKeys = (() => {
    const wantedKeys = gasSponsoringWanted(process.env);
    if (!wantedKeys.length) return [];
    if (!uptoCaip2.length) {
      console.warn("x402 upto gas sponsoring: X402_UPTO_GAS_SPONSORING is set but no network offers upto; nothing is declared.");
      return [];
    }
    const { keys, refused: notHonored } = gasSponsoringKeys(wantedKeys, uptoCaip2, uptoExtensionsByNetwork);
    for (const { key: extension, networks } of notHonored) console.warn(`x402 upto gas sponsoring: REFUSING ${extension}, the facilitator settling upto on ${networks.join(", ")} does not advertise it.`);
    if (keys.length) console.log(`x402 upto gas sponsoring: declaring ${keys.join(", ")} on the metered upto routes (${uptoCaip2.join(", ")}); /supported is read again every ${Math.round(UPTO_GAS_REFRESH_MS / 60_000)} minutes and a key its settler stops listing is withdrawn; a key first listed after boot waits for the next restart`);
    return keys;
  })();
  const uptoGasDeclarations = uptoGasKeys.length ? gasSponsoringDeclarations(uptoGasKeys) : null;
  // Each declaring route's extensions object, for the refresh below.
  const uptoGasRouteExtensions = [];
  // The day's cap on sponsored approvals (src/upto-gas-budget.js,
  // X402_UPTO_GAS_SPONSOR_DAILY_MAX): a payment that asks for sponsorship is
  // admitted only while its key is declared now, booked when its settle is
  // asked, and at the cap the 402s stop declaring. The declared keys follow
  // the refresher below once it exists.
  let uptoGasSync = () => {};
  const uptoGasBudget = createUptoGasBudget({ onChange: () => uptoGasSync() });
  let uptoGasLive = () => uptoGasKeys;
  const uptoGasDeclaredNow = () => (uptoGasBudget.open() ? uptoGasLive() : []);

  // x402 `batch-settlement` (payment channels; src/batch-settlement.js).
  // Unset X402_BATCH_SETTLEMENT_NETWORKS registers nothing and every 402 is
  // byte-identical. Set, a network is offered only when a routing
  // facilitator lists the kind, the scheme accepts that kind (validated HERE:
  // a kind @x402/core finds invalid at initialize() would refuse every rail),
  // the network has no floor or premium, a durable store is available and the
  // asset prices.
  let batchCaip2 = [];
  let batchNetworks = [];
  if (batchSettlementRequested(process.env)) {
    const wanted = batchNetworksWanted(process.env, beyondExact());
    const storeMode = batchStoreMode(process.env);
    let stores = null;
    try { stores = storeMode ? await makeBatchStores(storeMode) : null; } catch (e) { console.warn(`x402 batch-settlement: store unavailable (${String(e?.message || e).slice(0, 120)})`); }
    let refused = [];
    if (!walletAddress) {
      refused = wanted.map((caip2) => ({ caip2, word: "config", why: "no EVM payTo" }));
    } else if (!stores) {
      refused = wanted.map((caip2) => ({ caip2, word: "no-store", why: storeMode ? "store unavailable" : "no durable store (REDIS_URL unset; X402_BATCH_SETTLEMENT_STORE=memory names the single-process store)" }));
    } else {
      const reads = await Promise.all(facilitatorClients.map(async (client) => {
        try { return await client.getSupported(); } catch { return null; }
      }));
      const r = await selectBatchNetworks({
        wanted, clients: facilitatorClients, reads,
        floored: (c) => NETWORK_FLOORS.has(c),
        premium: (c) => NETWORK_PREMIUMS.get(c) || 0,
        makeScheme: (caip2) => withMoney(newBatchScheme(walletAddress, stores), caip2),
        canPrice: (scheme, caip2) => scheme.parsePrice(0.001, caip2),
      });
      batchNetworks = r.networks;
      refused = r.refused;
    }
    // A listed network the plain EVM offer does not carry is a line in the
    // log, never a row on /api/rails: that surface lists only networks this
    // server offers.
    for (const c of batchNetworksListed(process.env)) if (!wanted.includes(c)) console.warn(`x402 batch-settlement: ${c} is not in the plain EVM offer; not offered.`);
    batchCaip2 = batchNetworks.map((n) => n.caip2);
    for (const { caip2, why } of refused) console.warn(`x402 batch-settlement: REFUSING ${caip2}, ${why}.`);
    setBatchOffer({ requested: true, networks: batchCaip2, refused, store: stores?.mode || null, stores });
  }

  // accepts[0].outputSchema (src/accept-output-schema.js): the accept below
  // declares it, this patch carries it onto the requirement the core builds -
  // the one object that is both the 402 and what verify matches against.
  installAcceptOutputSchema(x402ResourceServer);
  // The CASHCAT accept leaves a 402 that has no current quote for it
  // (src/cashcat-accept.js); with the accept off no option carries it.
  installCashcatOptionFilter(x402ResourceServer);
  // A buyer package released before it knew BNB Chain's tokens may refuse a
  // whole 402 over one accept it cannot price: its 402s leave those out.
  if (bnbRailEnabled()) installBnbOptionFilter(x402ResourceServer);
  // While the Algorand facilitator's sponsored sub-cent allowance for our
  // payTo is spent, a sub-cent route stops offering Algorand (it would be
  // served and then refused at settle) - src/avm-sponsorship.js. Installed
  // after the outputSchema patch, so it filters the finished list. The status
  // read is a boot timer, never a request; it is skipped for offline boots
  // (X402_SYNC_ON_START=false) unless a facilitator URL is named explicitly,
  // and the settle-refusal flip below works either way.
  if (algorandEnabled && configuredRails.avm.length && avmSubcentGateEnabled()) {
    installAvmSubcentGate(x402ResourceServer);
    if (syncOnStart || process.env.ALGORAND_FACILITATOR_URL) {
      startAvmSponsorshipRefresher({ facilitatorUrl: algorandFacilitatorUrl, payTos: [algorandWallet] });
      console.log(`Algorand sub-cent offer gate: on (sponsorship status re-read every ${Math.round(AVM_SPONSORSHIP_REFRESH_MS / 1000)} s; AVM_SUBCENT_GATE=off disarms)`);
    }
  }
  // The tailored 402 (src/network-hint.js): a request that names its
  // wallet's network (X-Agent402-Network) gets that network's accepts first.
  // Installed LAST, so it is the outermost wrapper: every option filter above
  // reads the tailored list, and a request with no hint reaches them with the
  // route's own options array, unchanged.
  installNetworkHintTailor(x402ResourceServer);
  // A second facilitator on Solana mainnet (SOLANA_FACILITATOR_URL, ordered
  // list; SOLANA_FACILITATOR_SHARE, percent of Solana quotes, default 50):
  // each 402 names one facilitator's fee payer, and a paid x402 Solana
  // transaction settles only at the facilitator whose fee payer it names
  // (src/svm-facilitator-split.js). Not a routing client: it can never take
  // another network, and unset leaves every lookup the vendor's own.
  let svmSplit = null;
  const svmSplitUrls = facilitatorUrlList(process.env.SOLANA_FACILITATOR_URL);
  if (svmSplitUrls.length && svmCaip2.includes(SVM_SPLIT_NETWORK)) {
    const share = parseSvmShare(process.env.SOLANA_FACILITATOR_SHARE);
    if (share === null) {
      console.warn(`WARNING: SOLANA_FACILITATOR_SHARE is not an integer percent 0-100; every Solana offer stays on the boot-order facilitator`);
    } else {
      const entries = svmSplitUrls.map((url) => {
        const label = `Solana listed (${url})`;
        const client = new SvmClarifyingFacilitatorClient({ url });
        wireSideFacilitator(label, client);
        return { url, label, client };
      });
      svmSplit = createSvmFacilitatorSplit({ entries, share });
      activeSvmSplit = svmSplit;
      if (process.env.X402_SYNC_ON_START !== "false") await svmSplit.check();
      else svmSplit.check().catch(() => {});
      svmSplit.start(Math.max(10_000, Number(process.env.SOLANA_FACILITATOR_RECHECK_MS) || 600_000));
      const st = svmSplit.status();
      console.log(`Solana: ${st.active ? `${st.active} takes ${share}% of Solana quotes; the boot-order facilitator takes the rest` : "no listed facilitator confirmed; every Solana offer names the boot-order facilitator"}. A paid x402 Solana transaction settles only at the facilitator whose fee payer it names (no cross-facilitator fallback).`);
    }
  }
  let server = new x402ResourceServer(facilitatorClients)
    .registerExtension(bazaarResourceServerExtension)
    .registerExtension(builderCodeResourceServerExtension);
  // Installed before the settle preference, so an operator-tagged request's
  // scope still wins its lookups.
  if (svmSplit) svmSplit.install(server);
  // Per-request facilitator preference (operator-gated): the three lookups
  // that name a facilitator read the request's scope first; an untagged
  // request takes the vendor's own lookup (src/settle-preference.js).
  installSettlePreference(server);
  // SOL runway of every Solana fee payer a quote can name (the split's listed
  // facilitators and the boot-order one), read on the gas check's cadence.
  if (svmCaip2.includes(SVM_SPLIT_NETWORK) && syncOnStart && !/^off$/i.test(String(process.env.FACILITATOR_GAS_CHECK || "").trim())) {
    const kindServer = server;
    startSvmFeePayerGasCheck({
      split: () => svmSplit,
      bootFeePayer: () => { try { return kindServer.getSupportedKind(2, SVM_SPLIT_NETWORK, "exact")?.extra?.feePayer || null; } catch { return null; } },
    }).catch((e) => console.warn(`WARNING: Solana fee payer gas check did not start (${String(e?.message || e).slice(0, 120)})`));
  }
  // A batched payment is verified and settled by the Gateway client; every
  // other payment takes the vendor's own lookup (installed after the settle
  // preference, so a tagged plain request still reads its own scope).
  // A resend of a payment Gateway left pending is resolved against Gateway's
  // transfer record first; a sale already booked for that transfer refuses
  // it, and so does an owed debt booked for it (the buyer is repaid). The
  // resolver (started above) settles entries nobody resends.
  if (gatewayClient && gatewayKinds.size) {
    installGatewayRouting(server, gatewayClient, new Set(gatewayKinds.keys()), {
      pendingBook: await gatewayPendingBook(),
      wasServed: async ({ tx }) => !!(await saleByTransferId(tx)),
      owedExists: async (tx) => !!(await owedByTransferId(tx)),
    });
  }
  const evmExactSchemeFor = (caip2) => (caip2 === ROBINHOOD_CAIP2 ? makeUsdgScheme()
    : caip2 === MONAD_CAIP2 ? makeMonadUsdcScheme()
    : caip2 === CELO_CAIP2 ? makeCeloUsdcScheme()
    : TIER1_USDC[caip2] ? makeTier1UsdcScheme(caip2)
    : new ExactEvmScheme());
  for (const caip2 of evmCaip2) server = server.register(caip2, evmExactSchemeFor(caip2));
  // `upto` — variable-amount settlement. The buyer signs a Permit2
  // authorization for a CEILING and the facilitator settles the amount the
  // seller names at settle time, never above it. `exact` cannot express that:
  // the price is fixed in the 402 before the handler runs, which is why the
  // gateway prices in flat tiers and clamps max_tokens to defend margin instead
  // of billing what a call actually cost.
  //
  // SHIPS DARK. Registering a scheme adds an accepts entry to EVERY 402 on the
  // affected network, so this changes the payment negotiation of every buyer on
  // the site. On a service where a malformed 402 means nobody can pay, that is
  // not a change to make implicitly. Default OFF; enable per-network via
  // X402_UPTO_NETWORKS once a canary has settled a real sub-ceiling payment.
  //
  // Registration is ADDITIVE, never a replacement: `exact` stays registered for
  // the same network, so both appear in accepts at the same amount and an
  // exact-only buyer negotiates exactly as it does today. Same
  // backwards-compatible shape as the MPP shim.
  //
  // Advertising a scheme our facilitator cannot settle would be worse than not
  // offering it, so a network is only registered when a configured facilitator
  // actually advertises upto for it at /supported.
  for (const caip2 of uptoCaip2) {
    server = server.register(caip2, withMoney(new UptoEvmScheme(), caip2));
    console.log(`x402 upto: variable-amount settlement offered on ${caip2}`);
  }
  // Channel accepts (batch-settlement), registered beside exact on the
  // networks the gate above kept. Additive, like upto: exact is untouched.
  for (const n of batchNetworks) {
    server = server.register(n.caip2, n.scheme);
    console.log(`x402 batch-settlement: payment channels offered on ${n.caip2}`);
  }
  if (batchNetworks.length && syncOnStart) {
    startBatchManagers({ networks: batchNetworks, payTo: walletAddress, intervals: batchIntervals(process.env), withLease: async (name, opts, fn) => (await import("./state-db.js")).withLease(name, opts, fn) });
  }
  for (const caip2 of svmCaip2) server = server.register(caip2, new ExactSvmScheme());
  // Stellar/Algorand clients were constructed above (pre-probe); only their
  // scheme registrations live here, and only for networks that survived it.
  if (stellarEnabled) for (const caip2 of stellarCaip2) server = server.register(caip2, new ExactStellarScheme());
  if (algorandEnabled) for (const caip2 of avmCaip2) server = server.register(caip2, new ExactAvmScheme());
  // Arc names no settle fallback: Circle is the one facilitator that settles
  // it, so a re-settle elsewhere could only fail, and an Arc payload is never
  // sent to a facilitator that does not own the chain.
  // Celo's settle order follows the facilitator that is settling: after
  // consecutive out-of-funds refusals the first-tried facilitator is demoted
  // for a cool-down and its alternates settle first (src/settle-demotion.js).
  const celoPrimary = solvadorCeloClient || celoClient;
  if (celoPrimary) {
    const label = solvadorCeloClient ? "Solvador (Celo primary)" : "Celo";
    // Alternates only under the same opt-in as the fallback chain
    // (PAYMENT_SETTLE_FALLBACK); without it a demotion is recorded and paged
    // on (facilitatorFunds) but the order stays.
    const fallbackOn = /^(1|true|yes|on)$/i.test((process.env.PAYMENT_SETTLE_FALLBACK || "").trim());
    const alternates = () => (!fallbackOn ? [] : solvadorCeloClient
      ? (celoClient ? [{ name: "Celo", client: celoClient }] : [])
      : fallbackCandidatesFor(CELO_CAIP2, payAiClient, solvadorClient));
    withSettleDemotion(celoPrimary, {
      network: CELO_CAIP2, label, alternates, isPreBroadcast: isPreBroadcastSettleRejection,
      onRefusal: (r) => toolFailureMonitor().noteFacilitatorRefusal(r),
    });
    DEMOTION_NETWORKS.add(CELO_CAIP2);
  }
  const settleFallbackOverrides = {
    [ARC_CAIP2]: [],
    // BNB Chain: PayAI is the one facilitator that settles it.
    [BNB_CAIP2]: [],
    // With a second Solana facilitator, no Solana settle fallback: the
    // transaction names one facilitator's fee payer, and no other can co-sign it.
    ...(svmSplit ? { [SVM_SPLIT_NETWORK]: [] } : {}),
    ...(solvadorCeloPrimary ? { [CELO_CAIP2]: celoClient ? [{ name: "Celo", client: celoClient }] : [] } : {}),
    // Robinhood's listed fallbacks first (those whose /supported confirmed
    // exact on 4663), then the chain it had before. Read at settle time: the
    // boot check may still confirm or drop one.
    // Our own relayer, when configured, comes after them.
    // Ink: its listed fallbacks (confirmed ones, read at settle time), then
    // our own relayer when INK_RELAYER_KEY is set; no default-chain
    // facilitator settles Ink.
    ...(inkEnabled ? { [INK_CAIP2]: () => [...inkFallbacks.filter((f) => f.confirmed), ...(inkOwnRelayer ? [inkOwnRelayer] : [])] } : {}),
    ...(robinhoodFallbacks.length || ownRelayer ? { [ROBINHOOD_CAIP2]: () => cashcatGuardedFallbacks([...robinhoodFallbacks.filter((f) => f.confirmed), ...(ownRelayer ? [ownRelayer] : []), ...fallbackCandidatesFor(ROBINHOOD_CAIP2, payAiClient, solvadorClient)]) } : {}),
    // Base and Polygon: the chain they always had, then the issuer's
    // facilitator last, once its /supported listed the network.
    ...(circleEvm ? lastResortFallbackOverrides({ networks: circleEvmWanted, payAiClient, solvadorClient, last: { name: CIRCLE_EVM_LABEL, client: circleEvm }, confirmed: circleEvmConfirmed }) : {}),
  };
  // Per-network settle deadlines on every routing client (src/settle-deadlines.js):
  // the chain check, the slow-primary switch (to the same fallbacks the
  // settle-fallback chain asks, only under its opt-in) and the hard cap.
  // Outermost, so the cap covers the settle demotion's alternates too.
  {
    const switchOn = /^(1|true|yes|on)$/i.test((process.env.PAYMENT_SETTLE_FALLBACK || "").trim());
    facilitatorClients.forEach((c, i) => withSettleDeadline(c, {
      labelOf: (n) => (facilitatorLabelOfs[i] ? facilitatorLabelOfs[i](n) : facilitatorLabels[i]) || `#${i}`,
      alternatesFor: (n) => (switchOn ? fallbackCandidatesFor(n, payAiClient, solvadorClient, settleFallbackOverrides) : []),
      isPreBroadcast: isPreBroadcastSettleRejection,
      exclude: (p, r) => isGatewayBatchedPayment(p) || isGatewayBatchedPayment(r),
      noteAsked: noteSettleAsked,
    }));
  }
  registerFacilitatorFailureHooks(server, payAiClient, solvadorClient, settleFallbackOverrides, { outageFor: (network) => (network === ROBINHOOD_CAIP2 ? robinhoodOutage : null) });
  // Contract wallets on Arc (ARC_CONTRACT_WALLETS=on) pay only routes whose
  // effect is not keyed on the payer. An identity-bound route (memory, attest,
  // feedback, my-usage, receipts) keys the caller on authorization.from; for a
  // contract wallet that is the CONTRACT's address, and who may sign for it is
  // whatever its isValidSignature says at the moment of the check (it can
  // accept any signer, or change owners), so it is not the single-key
  // attribution an EOA gives. Those routes refuse a contract-wallet signature
  // before verification (no RPC call, nothing charged); so does any request
  // this hook cannot place on a known non-identity route.
  if (circleClient && evmCaip2.includes(ARC_CAIP2) && arcContractWalletsEnabled()) {
    const contractOkRoutes = new Set(Object.entries(catalog || {})
      .filter(([route, item]) => contractWalletEligible(route, item) && isComputePayablePath(route.split(" ")[1]))
      .map(([route]) => route));
    registerArcContractWalletRouteGate(server, contractOkRoutes);
    console.log(`Arc: contract-wallet signatures accepted (ARC_CONTRACT_WALLETS=on) on ${contractOkRoutes.size} pure-CPU routes (no model, paid upstream, spend-first, lasting effect or identity binding)`);
  }
  // A Solana wallet refused for funding several times in a row is answered
  // from the funding hold, without the facilitator, until its Retry-After
  // passes (src/svm-funding-refusal.js).
  if (configuredRails.svm.length) {
    const { registerSvmFundingHold } = await import("./svm-funding-refusal.js");
    const { rememberHint, needsOf } = await import("./verify-hint.js");
    registerSvmFundingHold(server, {
      remember: (payload, h, requirements) => rememberHint(payload, { ...h, ...(needsOf(requirements) ? { needs: needsOf(requirements) } : {}) }),
      count: (network, reason, held) => toolFailureMonitor().noteFundingRefusal({ network, reason, held }),
    });
    // The transaction's structure against this route's accept, off unless
    // SVM_STRUCTURE_CHECK is set (src/svm-structure-check.js).
    const { registerSvmStructureCheck } = await import("./svm-structure-check.js");
    registerSvmStructureCheck(server, { remember: (payload, h) => rememberHint(payload, h) });
  }
  // A discounted request (src/returning-wallet.js) settles only for the
  // wallet the discount was given to: checked with the other hooks that can
  // abort a settle, before the authorization claim.
  registerReturningWalletSettleHook(server);
  // A cheaper retry (src/cheaper-retry.js) settles only for the token's payer,
  // and claims the token's id once; a second use is refused, uncharged.
  registerCheaperRetrySettleHook(server);
  // The verified payment, kept on its request for the settle point of a run
  // that settles before its upstream work (src/settle-first.js).
  registerVerifiedPaymentStash(server);
  // A payment that asks for its Permit2 approval's gas to be sponsored is
  // admitted only on the upto scheme while this server declares that key and
  // the day's cap reads open (src/upto-gas-budget.js), a cheap check that
  // takes no place; a verified one is then admitted, before the handler runs,
  // on booked approvals plus the places runs in flight hold (the only gate: a
  // place admitted is never refused at the settle). A throw in either refuses it, uncharged. A
  // refusal's words reach the buyer through the verify hint (the core keeps
  // only the reason code): how to approve Permit2 and pay with no sponsorship.
  const { rememberHint: uptoGasRemember } = await import("./verify-hint.js");
  server.onBeforeVerify(refusingHook(HOOK_NAMES.uptoGasBudget, uptoGasVerifyCheck({ budget: uptoGasBudget, declared: uptoGasDeclaredNow, remember: uptoGasRemember }), UPTO_GAS_CHECK_REFUSAL));
  server.onAfterVerify(refusingHook(HOOK_NAMES.uptoGasPlace, uptoGasPlaceCheck({ budget: uptoGasBudget, responseOnce, remember: uptoGasRemember }), UPTO_GAS_CHECK_REFUSAL));
  // A sponsored approval's place admitted after verification is never
  // refused at the settle (src/upto-gas-budget.js): admission is its only
  // gate. A run that ends with no settle (an error answer, a thrown handler,
  // a later refusal, an aborted settle) gives its place back at once.
  server.onVerifiedPaymentCanceled(passingHook(HOOK_NAMES.uptoGasEnd, uptoGasRunCanceled(uptoGasBudget)));
  // A signed nonce not in its rail's one shape (src/payment-nonce-shape.js)
  // is refused before verify, uncharged, so the replay identity never
  // depends on what a facilitator checks.
  registerNonceShapeHook(server);
  registerWalletBlocklistHook(server);
  registerClientGoneSettleHook(server);
  registerInflightCoverSettleHook(server);
  // A first-call allowance grant (src/first-call-allowance.js) skips the
  // settle of its served 200: after the hooks that abort a settle, before the
  // authorization claim, so a skipped settle never holds that claim.
  registerFirstCallAllowanceSettleHook(server);
  // One authorization, one answer (src/settlement-claims.js). The claim runs
  // after the hooks that may abort a settle, so an aborted settle never holds
  // the authorization; the release runs after the failure hooks, so it fires
  // only when nothing recovered the payment.
  registerSettlementClaimHooks(server);
  // The charge leaves here: the last hook that can abort or skip a settle is
  // the claim above, so a request this hook sees is one whose facilitator
  // call follows (src/hangup-settlement.js markSettleSent). Nothing that can
  // end the chain may be registered after it. When the mark refuses the
  // settle (its throw cancels it before the facilitator call), the
  // authorization claims taken above are released at once, so the buyer's
  // retry with the same authorization is not refused as a duplicate.
  registerSettleSentHook(releasingClaimsOnRefusal(server, { sentBefore: settleSentWhileConnected }));
  // A sponsored approval's place is booked only once its settle succeeded
  // with a transaction (src/upto-gas-budget.js), under the place's own payer
  // and network; a run that ends without one gives its place back.
  server.onAfterSettle(passingHook(HOOK_NAMES.uptoGasBook, uptoGasBookNote(uptoGasBudget)));
  registerSettlementClaimRelease(server);
  // A settle failure that names a transaction may still land: booked and
  // read from the chain, and owed if it did (src/late-settlements.js).
  // Registered after every hook that can recover the payment, so it sees
  // only failures nothing settled.
  registerLateSettleHook(server, lateSettleBook);
  // A sponsored approval's settle that failed and that nothing recovered
  // (after every recovering hook): booked when it may still land, its
  // approval perhaps submitted (an entry for the late-settlement book, or a
  // settlement_pending answer a pending book reconciles later); otherwise its
  // place is given back.
  server.onSettleFailure(passingHook(HOOK_NAMES.uptoGasEnd, uptoGasSettleFailed({ budget: uptoGasBudget, mayHaveLanded: settleMayStillLand })));
  startLateSettleReconcile();
  // The settle deadlines' chain check reads the payment's settle context
  // (src/settle-deadlines.js). A note only: it never ends the chain.
  server.onBeforeSettle(passingHook(HOOK_NAMES.settleDeadline, (ctx) => { noteSettleContext(ctx); }));
  // Per-phase timing (src/paid-phase-timing.js). Registered last: a hook
  // that aborts settlement first leaves no settle mark, which is the truth.
  registerPhaseTimingHooks(server);
  // Log the OFFERED set, not the requested one: the drop-don't-break guards
  // above (Robinhood/Monad/Celo/Solvador-primary) may have removed EVM chains,
  // and a boot log claiming an unoffered rail sends the next debugger the
  // wrong way (it did, 2026-07-28: a keyless optimism boot logged optimism).
  const offeredCaip2 = new Set([...evmCaip2, ...svmCaip2, ...stellarCaip2, ...avmCaip2]);
  const offeredNames = networks.filter((n) => offeredCaip2.has(NETWORKS[n]));
  // Observe the outcome for railStatus(); does not affect it.
  // A gated rail its facilitator does not list, and this server never
  // offered, is not configured-but-dropped: it is absent on purpose.
  railsConfigured = networks.filter((n) => !(arcDeliberatelyAbsent && NETWORKS[n] === ARC_CAIP2));
  railsOffered = [...offeredNames];
  railsOfferFinal = true;
  // A primary network a drop guard took off the offer is not named as the
  // primary anywhere public: those surfaces name the first offered network
  // (src/public-networks.js publicPrimaryNetwork). Said once, loudly, with
  // the variable to set.
  if (offeredNames.length && !offeredNames.includes(network)) console.warn(primaryNotOfferedWarning(network, offeredNames[0]));
  // The public facilitator map names only what this server offers: each
  // offered network's CAIP-2 id and every v1 name that maps to it.
  // The public-index disclosure names a listed chain only while it is offered.
  setPublicIndexOfferedChains(publicIndexOfferedChains(offeredCaip2));
  for (const w of publicIndexUnofferedWarnings()) console.warn(w);
  offeredNetworkKeys = new Set([...offeredCaip2, ...Object.keys(NETWORKS).filter((n) => offeredCaip2.has(NETWORKS[n]))]);
  // A gated rail joins the runtime surfaces (manifest chains, how-to-pay, its
  // chain page, nav, live revenue read) only now, from the FINAL offer.
  if (offeredCaip2.has(ARC_CAIP2)) { markGatedRailOffered(ARC_CAIP2); void recordGatedRailOffered(ARC_CAIP2); }
  for (const r of GATED_RAILS) if (r.caip2 !== ARC_CAIP2 && offeredCaip2.has(r.caip2)) { markGatedRailOffered(r.caip2); void recordGatedRailOffered(r.caip2); }
  // Printed once the routes are built (below), with what the cap removes.
  const acceptingLine = `Accepting USDC on: ${offeredNames.join(", ")} (${[...offeredCaip2].join(", ")})` +
    (robinhoodEnabled ? " - note: robinhood settles USDG, not USDC" : "");

  const solanaWallet = (process.env.SOLANA_WALLET_ADDRESS || "").trim();
  if (svmCaip2.length && solanaWallet) {
    console.log(`Solana payTo: ${solanaWallet}`);
    warnIfSolanaTokenAccountMissing(solanaWallet);
  }
  // Loud, because the failure is silent everywhere else: acceptsFor() below
  // simply omits the Solana option, so every 402 offers EVM chains only and
  // buyers never learn Solana was intended. Zero Solana revenue with no error
  // anywhere is exactly what that misconfiguration looks like.
  if (svmCaip2.length && !solanaWallet) {
    console.warn(
      "WARNING: PAYMENT_NETWORKS enables a Solana network but SOLANA_WALLET_ADDRESS is unset - " +
        "the Solana payment option will be OMITTED from every 402. Set SOLANA_WALLET_ADDRESS " +
        "(base58 Solana address) to actually accept USDC on Solana."
    );
  }

  // One payment option per enabled chain — agents pick the chain they hold funds on.
  // Identity-bound routes are the exception (EVM-only) — see acceptsForItem.
  // "Extract article" beats "Agent402.tools" as the name of a row in an index
  // of 14,000 resources. Falls back to the host name when a tool has no name,
  // so a listing is never anonymous.
  // 32 characters is the protocol's own ceiling on serviceName
  // (ResourceInfoSchema); the contract sweep fails the build on 33. Names are
  // cut once for the whole catalog, so two tools whose names differ (a tier
  // family) keep listings that differ (x402ServiceNames).
  const serviceNameFor = catalogServiceNameFor(catalog);
  const railsNow = () => ({ evmCaip2, svmCaip2, stellarCaip2, avmCaip2, walletAddress, solanaWallet, stellarWallet, algorandWallet, uptoCaip2, gatewayKinds, ...(batchCaip2.length ? { batchCaip2 } : {}) });
  // Routes whose 402 could not fit an upto accept past the first one (or the
  // gas sponsoring declaration) inside the per-route budget: they keep every
  // exact accept and one upto accept (uptoNetworkKept: Base before Arc), and
  // offer no more upto than that.
  const uptoWithheld = new WeakSet();
  // The channel (batch-settlement) and CASHCAT accepts are never withheld
  // for a listing's room: every route they apply to offers them (2026-12-14:
  // the budget judgment had left them off most production 402s with no word
  // anywhere). A 402 they take past 16 accepts gives the channel up first, in
  // the cap's stated order (CAP_DROP_FIRST, src/accepts-cap.js).
  // Routes whose 402 leaves no room for the BNB Chain accept beside their listing.
  const bnbWithheld = new WeakSet();
  // The Gateway batched networks past the default ones (GATEWAY_BUDGET_FREE_CAIP2)
  // that fit each route's budget beside its listing. A route with no entry
  // (not judged) offers none of them: fail closed.
  const gatewayExtraFit = new WeakMap();
  const GATEWAY_JUDGING = Symbol("judging");
  const acceptsFor = (item) => acceptsWith(item, acceptsForItem);
  // The same list before the cap (announcedAcceptsForItem): what the route
  // announces, read only to say what the cap removes (refreshCapDrops below).
  const announcedFor = (item) => acceptsWith(item, announcedAcceptsForItem);
  // The list the switches configure, before any judgment of a listing's
  // room (read only to say what such a judgment withholds: refreshCapDrops).
  const configuredFor = (item) => announcedAcceptsForItem(item, railsNow());
  const acceptsWith = (item, build) => {
    let rails = railsNow();
    if (rails.gatewayKinds instanceof Map && rails.gatewayKinds.size && gatewayExtraFit.get(item) !== GATEWAY_JUDGING && [...rails.gatewayKinds.keys()].some((c) => !GATEWAY_BUDGET_FREE_CAIP2.has(c))) {
      const fit = gatewayExtraFit.get(item);
      rails = { ...rails, gatewayKinds: new Map([...rails.gatewayKinds].filter(([c]) => GATEWAY_BUDGET_FREE_CAIP2.has(c) || (fit instanceof Set && fit.has(c)))) };
    }
    if (bnbWithheld.has(item)) rails = { ...rails, evmCaip2: rails.evmCaip2.filter((c) => c !== BNB_CAIP2) };
    if (!uptoWithheld.has(item)) return build(item, rails);
    const kept = uptoNetworkKept(rails.uptoCaip2);
    return build(item, { ...rails, uptoCaip2: kept ? [kept] : [] });
  };
  // Read at call time, like acceptsFor: a rail dropped or joined after boot
  // is reflected in what discovery publishes as well as in the 402.
  liveRails = railsNow;
  // The pages' CASHCAT count (src/cashcat-accept.js cashcatRouteCount): a
  // route whose 402 carries the accept, at its list price on 4663.
  setCashcatRouteCounter((def) => acceptsFor(def).some(isCashcatOption) && !underCashcatFloor(priceForNetwork(def.price, "eip155:4663")));

  // The payment-required header is one base64-encoded JSON blob carrying
  // description + discovery extensions.  Skill packs and tools with rich
  // schemas can push it past ~2900 bytes, which @x402/fetch fails to
  // negotiate.  Cap description and strip bulky output examples here; full
  // text lives on /api/pricing, /openapi.json, tool pages, and MCP surfaces.
  // Bazaar listing copy. The Bazaar caps descriptions at 500 chars (the old
  // 250-char slice here cut every flagship mid-sentence - seen on the live
  // listing 2026-08-19). Flagships get purpose-written "what + when" copy
  // (BAZAAR_DESCRIPTIONS, by slug); everyone else gets the catalog description
  // truncated at a SENTENCE boundary under 500, never mid-word with "...".
  const capDesc = (s) => bazaarCapDescription(s);
  // X402_BINARY_LISTINGS=off (read once, here, when the middleware is built:
  // a flip takes effect on restart) returns every listing to the shape it had
  // before binary routes named their bytes: application/json, output type
  // "json", and the tool's earlier sample (its def's legacyListingExample).
  const binaryListingsOn = binaryListingsEnabled();
  const binaryListed = (item) => binaryListingsOn && isBinaryListing(item);
  const slimDiscovery = (d, path, item) => {
    if (!d) return d;
    const slim = { ...d };
    if (slim.inputSchema) {
      const bounded = boundedSchema(slim.inputSchema, BAZAAR_INPUT_SCHEMA_MAX_BYTES);
      if (bounded) slim.inputSchema = bounded; else delete slim.inputSchema;
    }
    if (slim.output) {
      // Keep the output EXAMPLE in the bazaar declaration: discovery crawlers
      // (MPPScan's @agentcash/discovery, which x402scan also consumes) treat a
      // missing extensions.bazaar.schema.properties.output as an error-level
      // finding, and the example is what makes a listing invocable-with-
      // confidence. Catalog examples are small (p50 178B, max ~1.1KB measured
      // 2026-07-24); the 2KB guard keeps a future oversized example from
      // bloating every 402 for that route — the full example always lives in
      // /openapi.json.
      //
      // The example alone is documentation for a HUMAN. A buyer deciding
      // whether to pay is a machine, and a machine reading only an example
      // learns nothing it can rely on - an outside audit (issue #1047,
      // 2026-08-29) made exactly that finding about our /openapi.json. So the
      // declaration also carries a TYPED schema derived from the same example.
      // It is byte-bounded because the buyer echoes this challenge back inside
      // its payment payload (scripts/test-challenge-size.js): the schema
      // shallows a level at a time to fit and is dropped rather than blow the
      // budget. The complete typed schema is always in /openapi.json, which
      // the listing links. One copy here, never one per accept: with 13 rails
      // a per-accept schema would cost 13x on every 402.
      // A tool whose published example answers raw bytes (its def's
      // mimeType, src/tool-media-type.js) carries a string naming those bytes
      // and a string schema with their media type, never a JSON object a
      // buyer could take for the answer's shape.
      if (!binaryListingsOn && item?.legacyListingExample !== undefined) slim.output = { ...slim.output, example: item.legacyListingExample };
      if (binaryListed(item)) {
        // output.type is set where the block is declared (declareFor below):
        // the extension's declare helper writes "json" whatever it is handed.
        slim.output = { example: binaryOutputExample(item), schema: binaryOutputSchema(item) };
        return boundDiscoveryBlock(slim, BAZAAR_DISCOVERY_MAX_BYTES);
      }
      // The license fields every answer of the Open-Meteo tools carries
      // (src/data-attribution.js) are the same on every answer and stay in
      // /openapi.json's example; the 402 sample is read without them, so they
      // never take room from the listing's description or its sample.
      // So are the answer-only source credits and the source license note
      // (withoutAnswerOnlyFields).
      const example = withoutAnswerOnlyFields(withoutLicenseFields(slim.output.example));
      const oversized = example !== undefined && JSON.stringify(example).length > 2048;
      // The read-time fields every live answer carries (src/read-time.js) are
      // listed in /openapi.json and left out here, like the license fields.
      // A route with a written listing schema (BAZAAR_OUTPUT_SCHEMAS) lists it
      // in place of the one typed from its example, beside the same example.
      const written = item?.slug && Object.hasOwn(BAZAAR_OUTPUT_SCHEMAS, item.slug) ? BAZAAR_OUTPUT_SCHEMAS[item.slug] : null;
      const schema = oversized ? null : (written ?? boundedResponseSchemaFor(path, example, BAZAAR_SCHEMA_MAX_BYTES, withoutNextOutput(withoutReadTimeOutput(slim.output.optional))));
      slim.output = {
        type: slim.output.type || "json",
        ...(example !== undefined
          ? { example: oversized ? examplePointer() : example }
          : {}),
        ...(schema ? { schema } : {}),
      };
    }
    return boundDiscoveryBlock(slim, BAZAAR_DISCOVERY_MAX_BYTES);
  };

  const builderCode = process.env.BASE_BUILDER_CODE || null;
  if (builderCode) console.log(`Builder Code: ${builderCode} (Base onchain attribution enabled)`);

  // route -> () => its accepts over the rails offered NOW. The vendor reads a
  // route's `accepts` on every request, so a rail restored after boot joins
  // each 402 when these are run again (restoreRail below).
  const acceptsBuilders = new Map();
  const uptoWithheldRoutes = [];
  const routes = Object.fromEntries(
    Object.entries(catalog).map(([route, item]) => {
      const ext = {};
      const path = route.slice(route.indexOf(" ") + 1);
      const { keepListing, descriptionFirst, listingOmitsInputs, listingOmitsOutputFields, ...listed } = item.discovery || {};
      const discovery = withoutListingOmittedOutputFields(withoutListingOmittedInputs(listed, listingOmitsInputs), listingOmitsOutputFields);
      const slimmed = item.bazaar !== false && item.discovery ? slimDiscovery(discovery, path, item) : null;
      const listingText = capDesc(BAZAAR_DESCRIPTIONS[item.slug] || item.description);
      const fitOpts = { keepListing: keepListing === true, descriptionFirst: descriptionFirst === true };
      // Upto past the first network and the gas sponsoring declaration are
      // charged to this route's budget (uptoChallengeBytes), so switching
      // them on shrinks the listing instead of growing the 402's headers.
      const uptoNets = acceptsFor(item).filter((a) => a.scheme === "upto").length;
      const declares = !!uptoGasDeclarations && declaresUptoGasSponsoring(item) && uptoNets > 0;
      const uptoBytes = uptoChallengeBytes(uptoNets, declares ? uptoGasDeclarations : null);
      // A binary listing's declared block says output.type "binary"; the
      // same declare measures the fit and builds the extension.
      const declareFor = binaryListed(item) ? (b) => withBinaryOutputType(declareDiscoveryExtension(b)) : declareDiscoveryExtension;
      let fitted = fitChallenge(slimmed, listingText, declareFor, CHALLENGE_VARIABLE_MAX_BYTES - uptoBytes, fitOpts);
      let declareGas = declares;
      if (uptoBytes > 0 && fitted.bytes + uptoBytes > CHALLENGE_VARIABLE_MAX_BYTES) {
        uptoWithheld.add(item);
        uptoWithheldRoutes.push(route);
        declareGas = false;
        fitted = fitChallenge(slimmed, listingText, declareFor, undefined, fitOpts);
      }
      // The channel and CASHCAT accepts this route offers: counted first in
      // the judgments below, never judged themselves.
      const channelNets = batchCaip2.length ? acceptsFor(item).filter((a) => a.scheme === "batch-settlement").length : 0;
      // The BNB Chain accept (src/bnb-rail.js) the same way, ahead of no
      // other accept's room. Judged on the configured rails, so a rail
      // restored after boot meets the same verdict.
      if (configuredRails.evm.includes(BNB_CAIP2)) {
        const extra = acceptsFor(item).some(isCashcatOption) ? CASHCAT_ACCEPT_JSON_BYTES : 0;
        const spent = fitted.bytes + extra + (uptoWithheld.has(item) ? 0 : uptoBytes) + channelNets * BATCH_ACCEPT_JSON_BYTES;
        if (spent + bnbAcceptJsonBytes(bnbToken()) > CHALLENGE_VARIABLE_MAX_BYTES) bnbWithheld.add(item);
      }
      // The Gateway batched accepts past the default networks the same way,
      // after every other accept's room, network by network in offer order:
      // each one that still fits is offered on this route, the rest are not.
      if (gatewayKinds.size && [...gatewayKinds.keys()].some((c) => !GATEWAY_BUDGET_FREE_CAIP2.has(c))) {
        gatewayExtraFit.set(item, GATEWAY_JUDGING);
        const all = acceptsFor(item);
        const extras = all.filter((a) => a.extra?.name === GATEWAY_KIND_NAME && !GATEWAY_BUDGET_FREE_CAIP2.has(a.network));
        let spent = fitted.bytes + (uptoWithheld.has(item) ? 0 : uptoBytes)
          + channelNets * BATCH_ACCEPT_JSON_BYTES
          + (all.some(isCashcatOption) ? CASHCAT_ACCEPT_JSON_BYTES : 0)
          + (configuredRails.evm.includes(BNB_CAIP2) && !bnbWithheld.has(item) ? bnbAcceptJsonBytes(bnbToken()) : 0);
        const fit = new Set();
        for (const a of extras) {
          const bytes = gatewayAcceptJsonBytes(gatewayKinds.get(a.network));
          if (spent + bytes + GATEWAY_EXTRA_RESERVE_BYTES <= CHALLENGE_VARIABLE_MAX_BYTES) { fit.add(a.network); spent += bytes; }
        }
        gatewayExtraFit.set(item, fit);
      }
      if (fitted.slim) Object.assign(ext, declareFor(fitted.slim));
      if (ext.bazaar) LISTED_BAZAAR.set(route, ext.bazaar);
      const listingDescription = fitted.description;
      // The builder-code and payment-identifier declarations ride as the SDK
      // helper's `info` with a one-line schema (extensionInfoOnly): nothing
      // validates against the schema of either (the facilitator reads
      // builder-code `info.a`, a client reads payment-identifier
      // `info.required`, and the server checks an echo against `info` only),
      // while the SDK's two schemas cost about 800 bytes of every 402's
      // header block and again of the buyer's payment header, which echoes them.
      if (builderCode) Object.assign(ext, { [BUILDER_CODE]: extensionInfoOnly(declareBuilderCodeExtension(builderCode)) });
      // x402 payment-identifier (optional): a buyer MAY attach a payment id to
      // its payload; we honour it as an Idempotency-Key alias (server.js
      // idemHashKey). Declared so CDP-native clients (x402Client extensions,
      // awal, purl) know the seller understands it.
      ext[PAYMENT_IDENTIFIER] = extensionInfoOnly(declarePaymentIdentifierExtension(false));
      // The first accept declares the extension's typed output schema (one
      // copy - the buyer echoes its chosen accept back in the payment).
      const firstAcceptSchema = acceptOutputSchemaEnabled() ? outputSchemaFromExtensions(ext) : null;
      // Tagged for the tailored 402 (src/network-hint.js): a request that names
      // its wallet's network reads the route's announced list through the tag.
      acceptsBuilders.set(route, () => tagTailorSource(withOutputSchemaOnFirstAccept(acceptsFor(item), firstAcceptSchema), () => announcedFor(item)));
      // Permit2 gas sponsorship: a metered /v1 route, or a route that takes
      // only upto for some bodies, that offers upto
      // (src/upto-gas-sponsoring.js declaresUptoGasSponsoring). Top level, one copy per 402.
      if (declareGas) { Object.assign(ext, uptoGasDeclarations); uptoGasRouteExtensions.push(ext); }
      return [
        route,
        {
          accepts: acceptsBuilders.get(route)(),
          description: listingDescription,
          // Per-TOOL service name, not the host name.
          //
          // Measured 2026-08-31: our 168 Bazaar listings all read
          // "Agent402.tools", so an agent browsing or searching the index sees
          // 168 identical rows. The sellers with the largest presence name each
          // resource for what it does, close to one distinct serviceName per
          // listing.
          // Being IN the index and being FINDABLE in it are different things,
          // and a row that says only "Agent402.tools" answers no query an agent
          // would type.
          //
          // It may also be why so few of ours register at all: 325 paid buys
          // produced 64 listings, a second payment for the same routes produced
          // one, and no observable property of the request explained which -
          // an indexer that treats identical serviceName + near-identical tags
          // as duplicates of a row it already holds would produce exactly that.
          // UNPROVEN (m2mcent.com has one serviceName across 965 listings, so
          // it cannot be the whole rule), but the change stands on
          // discoverability alone.
          serviceName: serviceNameFor(item),
          // Marketplace categorizers read these: the listing's own category
          // leads, and the protocol's sanitizer bounds the list (printable
          // ASCII, 32 chars each, case-insensitive dedupe, five at most).
          tags: bazaarTagsFor(item),
          // The content type the published example answers with: JSON, or
          // the raw bytes a binary tool sends (its def's mimeType).
          mimeType: binaryListed(item) ? listingMimeTypeOf(item) : JSON_MIME,
          resource: `${baseUrl}${route.split(" ")[1]}`,
          // Canonical brand icon on every Bazaar/discovery record. Without it,
          // downstream directories (OpenSea's x402 tools surface, etc.) scrape
          // the site favicon at index time and cache it forever — which is how
          // the pre-rebrand logo got frozen on OpenSea. The URL serves the
          // current 512px PNG mark; the path ends in .png because the Bazaar
          // lists PNG, JPG, WebP and GIF icons only.
          iconUrl: `${baseUrl}${BAZAAR_ICON_PATH}`,
          extensions: Object.keys(ext).length ? ext : undefined,
        },
      ];
    })
  );
  if (uptoWithheldRoutes.length) {
    console.warn(`x402 upto: ${uptoWithheldRoutes.length} route(s) offer upto on ${uptoNetworkKept(uptoCaip2)} only, with no gas sponsoring declaration: the further upto accepts did not fit the per-route 402 budget (${uptoWithheldRoutes.slice(0, 5).join(", ")}${uptoWithheldRoutes.length > 5 ? ", ..." : ""}).`);
  }

  // Wildcard price entries for paths that are deliberately NOT catalog tools —
  // today just the retired pairwise converters. They must never enter `catalog`:
  // the boot-time shadow guard rejects that shape, and ~970 phantom rows would
  // land in /api/pricing, /openapi.json, the sitemap, the tool count, and
  // bazaar-register (which BUYS a listing per route). A wildcard keeps the
  // paywall honest with one entry and leaves every catalog-derived surface
  // untouched. `bazaar: false` on the caller's side keeps the discovery
  // extension off, which is also what x402 wants for `*` patterns.
  for (const [route, cfg] of Object.entries(extraRoutes)) {
    acceptsBuilders.set(route, () => tagTailorSource(acceptsFor(cfg), () => announcedFor(cfg)));
    routes[route] = {
      accepts: acceptsBuilders.get(route)(),
      description: capDesc(cfg.description),
      serviceName: "Agent402.tools",
      tags: sanitizeTags([cfg.category, "agents", "x402", "tools"]),
      mimeType: "application/json",
      resource: `${baseUrl}${route.split(" ")[1]}`,
      iconUrl: `${baseUrl}${BAZAAR_ICON_PATH}`,
    };
  }

  // ---- What the cap removes from each route's 402 (src/accepts-cap.js) ----
  // Every route's announced list (before the cap, plus the x402 lnbtc entry a
  // GET route gets while that rail offers it: src/x402-lnbtc.js appends it
  // after the paywall and caps again) against the list its 402 carries; one
  // summary per distinct shape. Run now and again whenever the accepts are
  // rebuilt (applyOffer below), and when the Lightning predicate is set.
  const capDropRoute = (route) => (Object.prototype.hasOwnProperty.call(catalog, route) ? catalog[route] : Object.prototype.hasOwnProperty.call(extraRoutes, route) ? extraRoutes[route] : null);
  const refreshCapDrops = () => {
    try {
      const LN = { scheme: "exact", network: LNBTC_MAINNET };
      const entries = [];
      for (const route of acceptsBuilders.keys()) {
        const item = capDropRoute(route);
        const offered = routes[route]?.accepts;
        if (!item || !Array.isArray(offered)) continue;
        let ln = false;
        try { ln = lnbtcRouteOffered(route, item) === true; } catch { ln = false; }
        entries.push({ route, announced: ln ? [...announcedFor(item), LN] : announcedFor(item), offered: ln ? capAccepts([...offered, LN]) : offered });
      }
      const report = summarizeCapDrops(entries, { isCashcat: isCashcatOption });
      setCapDropReport(report);
      try {
        setWithheldReport(summarizeWithheld(entries.map(({ route, announced }) => {
          const item = capDropRoute(route);
          return { route, configured: configuredFor(item), announced: announced.filter((a) => !String(a?.network || "").startsWith("lnbtc:")) };
        }), { isCashcat: isCashcatOption }));
      } catch (e) {
        setWithheldReport(null);
        console.warn(`[payments] withheld: the report could not be built (${String(e?.message || e).slice(0, 160)})`);
      }
      return report;
    } catch (e) {
      console.warn(`[payments] cap-dropped: the report could not be built (${String(e?.message || e).slice(0, 160)})`);
      return null;
    }
  };
  refreshCapDropsNow = refreshCapDrops;
  {
    const report = refreshCapDrops();
    console.log(`${acceptingLine} - ${capDroppedLogClause(report, capDropNetworkName)}`);
    const held = withheldReport();
    if (held?.status === "withheld") console.warn(`WARNING: configured payment options are left off some 402s for the listing's room (${withheldLogClause(held, capDropNetworkName)}); /api/gateway-status acceptsWithheld reads withheld.`);
    if (report?.tail.some((r) => !r.accepted)) console.warn(`WARNING: the ${MAX_ACCEPTS_PER_402}-accept cap cuts accepts beyond its drop order from some 402s (${capDroppedLogClause({ ...report, byOrder: [], tail: report.tail.filter((r) => !r.accepted) }, capDropNetworkName)}); /api/gateway-status capDropped reads tail-cut.`);
  }

  // Every HTTP resource server over the core server above is built here, and
  // each carries the settle-once echo: the core's verified-payment stash lets
  // a run settle before its upstream work (src/settle-first.js), so the
  // settlement each server's middleware calls after the handler must answer
  // that settle, not settle the same payment again. Installed before the
  // vendor middleware is built, since it calls processSettlement per request.
  // (scripts/test-settle-once-servers.js fails a server built any other way.)
  const httpServerOverCore = (routeConfigs) => installSettleOnceEcho(new x402HTTPResourceServer(server, routeConfigs));

  // The hosted connector's x402 twins (src/mcp-x402-routes.js): keyed by the
  // HTTP route they stand beside, quoting that route's own accepts builder
  // (the same price on every chain, rebuilt with it when a rail is restored)
  // with the resource named `${baseUrl}/mcp` and an MCP discovery extension.
  // A second HTTP resource server over the SAME core server serves them, so
  // every verify and settle hook is the one the HTTP route runs; a request
  // reaches it only when the twin gate flagged it.
  const mcpRouteConfigs = {};
  const mcpAcceptsBuilders = new Map();
  for (const spec of Array.isArray(mcpRoutes) ? mcpRoutes : []) {
    const httpCfg = spec && routes[spec.route];
    const build = httpCfg && acceptsBuilders.get(spec.route);
    if (!build || !spec.extensions?.bazaar) continue;
    const ext = { ...spec.extensions };
    for (const key of [PAYMENT_IDENTIFIER, BUILDER_CODE]) if (httpCfg.extensions?.[key] !== undefined) ext[key] = httpCfg.extensions[key];
    mcpAcceptsBuilders.set(spec.route, build);
    mcpRouteConfigs[spec.route] = {
      accepts: build(),
      description: httpCfg.description,
      serviceName: httpCfg.serviceName,
      tags: httpCfg.tags,
      mimeType: httpCfg.mimeType,
      resource: `${baseUrl}/mcp`,
      iconUrl: httpCfg.iconUrl,
      extensions: ext,
    };
  }
  const mcpHttpServer = Object.keys(mcpRouteConfigs).length ? httpServerOverCore(mcpRouteConfigs) : null;
  const mcpVendorMw = mcpHttpServer ? withBazaarHidden(mcpRouteConfigs, () => paymentMiddlewareFromHTTPServer(mcpHttpServer, undefined, undefined, false)) : null;
  // A flagged request this server does not price runs the HTTP route's own
  // paywall: never passed on unpaid.
  // The whole dispatcher runs inside the Solana facilitator split's scope
  // when SOLANA_FACILITATOR_URL is set (src/svm-facilitator-split.js).
  const withMcpTwins = (main, mcp) => {
    const mw = mcpX402Dispatch({ main, mcp, knows: mcpHttpServer ? mcpX402Knows(mcpHttpServer) : () => false });
    return svmSplit ? svmSplit.wrap(mw) : mw;
  };

  // X402_SYNC_ON_START=false skips the facilitator handshake at boot —
  // only for local testing where the facilitator is unreachable.
  //
  // NEVER SET THIS IN PRODUCTION. The handshake is what loads the facilitator's
  // supported scheme/network kinds, and @x402/core refuses to BUILD a 402 for a
  // pair it has not seen — so without it EVERY unpaid request answers 500
  // instead of 402. That is a total revenue outage wearing the costume of a
  // startup optimization: no buyer can read a price, nobody can pay, and
  // because a 5xx cancels settlement it is not even chargeable. Measured
  // directly: same server, same stub facilitator, this flag alone flips every
  // unpaid response from 402 to 500.
  //
  // Test scripts set it freely because they run FREE_MODE (no paywall to build)
  // or only exercise the PoW path, which never asks for a quote.
  // (`syncOnStart` is computed above, where the boot /supported guard needs it.)
  //
  // The vendor is handed `syncFacilitatorOnStart = false` ON PURPOSE and the
  // handshake is driven by src/x402-boot-init.js instead: since @x402/express
  // 2.25 the vendor's own eager init `process.exit(1)`s on a
  // RouteConfigurationError / FacilitatorCapabilityError, which turned the
  // /supported guard's escape hatch (and its fail-open branch) into a crash
  // lever. Ours keeps the pre-2.25 contract: paid routes 500 until a retry
  // succeeds, the free tier serves, the process stays up.
  //
  // The vendor's per-route bazaar check (an Ajv compile per route, one
  // synchronous loop) is moved off the boot path: see src/bazaar-route-check.js.
  const httpServer = httpServerOverCore(routes);
  installSettleFirst(httpServer);
  const vendorMw = withBazaarHidden(routes, () => paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false));
  // The sponsoring keys the 402s declare follow what the settling
  // facilitators advertise now (src/upto-gas-sponsoring.js): read again on a
  // timer that never holds the process open.
  if (uptoGasKeys.length && uptoGasRouteExtensions.length) {
    const sponsoring = createGasSponsoringRefresher({
      bootKeys: uptoGasKeys, uptoCaip2, declarations: uptoGasDeclarations, routeExtensions: uptoGasRouteExtensions, open: () => uptoGasBudget.open(),
      // A request of its own per client, past the 60 s memo (its answer becomes the memo).
      readSupported: () => Promise.all(facilitatorClients.map(async (client) => { try { return await (typeof client.__a402FreshSupported === "function" ? client.__a402FreshSupported() : client.getSupported()); } catch { return null; } })),
    });
    uptoGasLive = () => sponsoring.live();
    uptoGasSync = () => sponsoring.sync();
    // The day's window is read now and with every refresh, so bookings that
    // age out of the 24 h bring the declaration back.
    const readBudget = () => uptoGasBudget.readBooked().then(() => sponsoring.sync(), () => {});
    readBudget();
    const t = setInterval(() => { sponsoring.refresh().catch(() => {}).then(readBudget); }, UPTO_GAS_REFRESH_MS);
    if (typeof t.unref === "function") t.unref();
  }
  scheduleBazaarRouteCheck(routes);
  if (mcpHttpServer) scheduleBazaarRouteCheck(mcpRouteConfigs);
  if (!syncOnStart) return withMcpTwins(vendorMw, mcpVendorMw);
  // The first init never waits on a facilitator the boot read gave up on.
  // initialize() reads every facilitator's /supported through its memo, one
  // after another, and a boot read that got no answer within our limit is
  // still in flight there: the init, and every paid request waiting on it
  // (withGuardedInit), would wait for that facilitator to answer, though the
  // guard has already dropped the rails only it lists. Measured on a local
  // boot: one facilitator silent past the boot read held the first unpaid 402
  // for about 6 s (76 s with one silent for two minutes), where the build is
  // a few milliseconds. So for the first attempt such a facilitator's read
  // fails at once, exactly as a read that fails outright does (the init warns
  // and goes on with the others), and its own read is put back when the
  // attempt ends; the rail re-read below restores a rail it lists once it
  // answers. Only a facilitator that cannot win any (network, scheme) the
  // offer still carries is passed over: the init gives each pair to the
  // first facilitator in order that lists it, so one placed before every
  // facilitator that answered for some offered pair (CDP, first on Base, is
  // the case that matters: the Bazaar indexes what settles through it) is
  // still waited for, as before, and keeps its routes when it answers.
  // Nothing an offer carries changes, and no offered pair changes facilitator.
  const offeredAtInit = new Set([...evmCaip2, ...svmCaip2, ...stellarCaip2, ...avmCaip2]);
  const firstAnswering = new Map();
  (probedReads || []).forEach((r, j) => {
    for (const k of r?.supported?.kinds || []) {
      const key = `${k?.network} ${String(k?.scheme || "").toLowerCase()}`;
      if (offeredAtInit.has(String(k?.network)) && !firstAnswering.has(key)) firstAnswering.set(key, j);
    }
  });
  // Every pair the offer carries through these clients: exact on each
  // offered network, upto on each upto network, batch-settlement on each
  // channel network. A pair no answering facilitator lists can only be won
  // by one that did not answer.
  const offeredPairs = [...[...offeredAtInit].map((n) => `${n} exact`), ...uptoCaip2.map((n) => `${n} upto`), ...batchCaip2.map((n) => `${n} batch-settlement`)];
  const cannotWinAnOfferedPair = (i) => i >= 0 && offeredPairs.every((p) => firstAnswering.has(p)) && [...firstAnswering.values()].every((j) => j < i);
  const heldAtInit = failedReads.filter(({ client }) => cannotWinAnOfferedPair(facilitatorClients.indexOf(client))).map(({ client, label }) => {
    const own = Object.prototype.hasOwnProperty.call(client, "getSupported");
    const read = client.getSupported;
    client.getSupported = () => Promise.reject(new Error(`${label} gave no /supported answer at boot; it is read again in the background`));
    return () => { if (own) client.getSupported = read; else delete client.getSupported; };
  });
  const init = createGuardedInit(httpServer);
  if (heldAtInit.length) void init.ensure().finally(() => { for (const putBack of heldAtInit) putBack(); });

  // ---- A rail dropped on a FAILED /supported read rejoins the offer live ----
  //
  // Everything a 402 needs for a network is read at request time: the route's
  // `accepts` (replaced here), the scheme registered for the network, and the
  // resource server's two lookup maps (network -> the facilitator's
  // /supported answer, network -> the facilitator client), which its
  // initialize() fills once and the guarded init never refills. So a restore
  // is four synchronous writes in one turn, in the order a request reads them
  // last to first: the scheme, the two map entries, the offered list, the
  // accepts. No request can observe a half-restored rail, and initialize() is
  // never called again (it clears both maps before it awaits the
  // facilitators, which would 500 every paid route in between).
  //
  // Not restored here, and left for the next restart: Arc (its
  // contract-wallet route gate is registered only when Arc is in the boot
  // offer, and it fails closed on Circle's own answer), and on a restored
  // network the `upto` and Gateway batched accepts (each is decided from its
  // own boot read). The plain exact accept is what returns.
  const liveOf = () => new Set([...evmCaip2, ...svmCaip2, ...stellarCaip2, ...avmCaip2]);
  // Arc's contract-wallet gate exists only when Arc was in the boot offer, so
  // only then may Arc rejoin after the rail watch took it out.
  const arcInBootOffer = evmCaip2.includes(ARC_CAIP2);
  const applyOffer = (live) => {
    evmCaip2 = configuredRails.evm.filter((c) => live.has(c));
    svmCaip2 = configuredRails.svm.filter((c) => live.has(c));
    stellarCaip2 = configuredRails.stellar.filter((c) => live.has(c));
    avmCaip2 = configuredRails.avm.filter((c) => live.has(c));
    for (const [route, build] of acceptsBuilders) routes[route].accepts = build();
    for (const [route, build] of mcpAcceptsBuilders) mcpRouteConfigs[route].accepts = build();
    const report = refreshCapDrops();
    if (report) console.log(`[payments] rail re-read: ${capDroppedLogClause(report, capDropNetworkName)}`);
  };
  // `listers` (the rail watch): the clients that list the network now. A
  // lookup entry left from an earlier facilitator that no longer lists it is
  // replaced by the one that does; without it an entry the init wrote stands.
  const restoreRail = (caip2, { client, label, supported, listers = null }) => {
    if (caip2 === ARC_CAIP2 && !arcInBootOffer) return false;
    if (!init.initialized()) return "defer"; // the maps are filled by the first successful init
    const family = configuredRails.evm.includes(caip2) ? "evm" : configuredRails.svm.includes(caip2) ? "svm"
      : configuredRails.stellar.includes(caip2) ? "stellar" : configuredRails.avm.includes(caip2) ? "avm" : null;
    if (!family || (family === "stellar" && !stellarEnabled) || (family === "avm" && !algorandEnabled)) return false;
    if (liveOf().has(caip2)) return true;
    const responses = server.supportedResponsesMap, clients = server.facilitatorClientsMap;
    if (!(responses instanceof Map) || !(clients instanceof Map) || typeof server.getSupportedKind !== "function") {
      console.warn(`[payments] rail re-read: ${caip2} is listed again but this @x402/core keeps its facilitator lookup elsewhere; it returns at the next restart`);
      return false;
    }
    const kinds = (supported?.kinds || []).filter((k) => k?.network === caip2 && typeof k?.scheme === "string" && k.scheme.toLowerCase() === "exact" && Number.isInteger(k?.x402Version));
    if (!kinds.length) return false;
    const scheme = family === "evm" ? evmExactSchemeFor(caip2) : family === "svm" ? new ExactSvmScheme() : family === "stellar" ? new ExactStellarScheme() : new ExactAvmScheme();
    if (typeof scheme.validateFacilitatorSupport === "function") {
      const problem = kinds.map((k) => scheme.validateFacilitatorSupport(caip2, k, supported?.extensions || [])).find(Boolean);
      if (problem) { console.warn(`[payments] rail re-read: ${label} lists ${caip2} but not in a form its scheme accepts (${String(problem).slice(0, 140)}); it stays dropped`); return false; }
    }
    if (!server.hasRegisteredScheme(caip2, "exact")) server.register(caip2, scheme);
    for (const k of kinds) {
      const mapped = clients.get(k.x402Version)?.get(caip2)?.get(k.scheme);
      // The init already read it from an earlier facilitator (kept unless that one no longer lists it).
      if (server.getSupportedKind(k.x402Version, caip2, k.scheme) && (!Array.isArray(listers) || listers.includes(mapped))) continue;
      if (!responses.has(k.x402Version)) responses.set(k.x402Version, new Map());
      if (!clients.has(k.x402Version)) clients.set(k.x402Version, new Map());
      const byNet = responses.get(k.x402Version), clientByNet = clients.get(k.x402Version);
      if (!byNet.has(caip2)) byNet.set(caip2, new Map());
      if (!clientByNet.has(caip2)) clientByNet.set(caip2, new Map());
      byNet.get(caip2).set(k.scheme, supported);
      clientByNet.get(caip2).set(k.scheme, client);
    }
    const before = liveOf();
    applyOffer(new Set([...before, caip2]));
    // The vendor answers 500 on every paid route when one accept names a
    // pair it cannot build: ask it before the offer stands.
    let errors = [];
    try { errors = httpServer.validateRouteConfiguration(); } catch (e) { errors = [{ network: caip2, message: String(e?.message || e) }]; }
    if (errors.some((e) => e?.network === caip2)) {
      applyOffer(before);
      console.warn(`[payments] rail re-read: ${caip2} was not restored (${String(errors.find((e) => e?.network === caip2)?.message || "route check failed").slice(0, 160)}); it returns at the next restart`);
      return false;
    }
    const nowOffered = liveOf();
    railsOffered = networks.filter((n) => nowOffered.has(NETWORKS[n]));
    offeredNetworkKeys = new Set([...nowOffered, ...Object.keys(NETWORKS).filter((n) => nowOffered.has(NETWORKS[n]))]);
    if (!facilitatorFirstTriedByNetwork.has(caip2) || Array.isArray(listers)) facilitatorFirstTriedByNetwork.set(caip2, label);
    setPublicIndexOfferedChains(publicIndexOfferedChains(nowOffered));
    for (const r of GATED_RAILS) if (r.caip2 === caip2) { markGatedRailOffered(r.caip2); void recordGatedRailOffered(r.caip2); }
    for (const fn of railsChangedListeners) { try { fn(caip2, { offered: true }); } catch { /* a listener never blocks the offer */ } }
    return true;
  };
  // ---- A rail no facilitator confirms any more leaves the offer live ------
  //
  // The rail watch (src/rail-watch.js) hands an offered network here once its
  // facilitators' answers stop listing it. The same writes as a restore, in
  // reverse and in one turn: the offered list and every route's accepts (so
  // every 402, the Bazaar listing the 402 carries, /.well-known/x402,
  // /api/pricing and /openapi.json read the same set). The scheme and the
  // resource server's lookup entries stay: a payment signed against the
  // earlier 402 no longer matches any accept and is answered 402, and a
  // restore later reuses or replaces them. Never the last offered network,
  // and never one whose removal would leave a route with no accept.
  const dropRail = (caip2, word) => {
    if (!init.initialized()) return false;
    const before = liveOf();
    if (!before.has(caip2) || before.size <= 1) return false;
    const paying = (cfgs) => Object.keys(cfgs || {}).filter((r) => Array.isArray(cfgs[r]?.accepts) && cfgs[r].accepts.length);
    const had = { main: paying(routes), mcp: paying(mcpRouteConfigs) };
    applyOffer(new Set([...before].filter((c) => c !== caip2)));
    const emptied = [...had.main.filter((r) => !routes[r]?.accepts?.length), ...had.mcp.filter((r) => !mcpRouteConfigs[r]?.accepts?.length)];
    if (emptied.length) {
      applyOffer(before);
      console.warn(`[payments] rail watch: ${caip2} stays offered - ${emptied.length} route(s) would be left with no way to pay (first: ${emptied[0]})`);
      return false;
    }
    railDropWords.set(caip2, word);
    const nowOffered = liveOf();
    railsOffered = networks.filter((n) => nowOffered.has(NETWORKS[n]));
    offeredNetworkKeys = new Set([...nowOffered, ...Object.keys(NETWORKS).filter((n) => nowOffered.has(NETWORKS[n]))]);
    setPublicIndexOfferedChains(publicIndexOfferedChains(nowOffered));
    for (const fn of railsChangedListeners) { try { fn(caip2, { offered: false }); } catch { /* a listener never blocks the offer */ } }
    return true;
  };
  const candidates = droppedOnFailedRead.filter((c) => c !== ARC_CAIP2);
  if (recheck.enabled && failedReads.length && candidates.length) {
    railRecheck = createRailRecheck({ failed: failedReads, dropped: candidates, restore: restoreRail, firstMs: recheck.firstMs, maxMs: recheck.maxMs });
    railRecheck.start();
    console.log(`[payments] rail re-read: ${candidates.join(", ")} dropped on a failed /supported read; ${failedReads.map((f) => f.label).join(", ")} read again in ${Math.round(recheck.firstMs / 1000)} s, then on a backoff up to ${Math.round(recheck.maxMs / 1000)} s`);
  }
  // Every routing facilitator's /supported, read on a bounded schedule for
  // the life of the process (src/rail-watch.js): a configured rail one lists
  // rejoins the offer, an offered rail none confirms leaves it.
  const watch = railWatchSettings();
  if (railWatch) { railWatch.stop(); railWatch = null; } // a middleware built again in one process keeps one watch
  if (watch.enabled && supportedGuardOn && facilitatorClients.length) {
    railWatch = createRailWatch({
      facilitators: facilitatorClients.map((client, i) => ({ client, label: facilitatorLabels[i] || `#${i}`, supported: probedReads?.[i]?.supported || null })),
      configured: () => [...configuredRails.evm, ...configuredRails.svm, ...configuredRails.stellar, ...configuredRails.avm],
      offered: liveOf, restore: restoreRail, drop: dropRail,
      everyMs: watch.everyMs, backoffMaxMs: watch.backoffMaxMs, readsPerHour: watch.readsPerHour,
    });
    railWatch.start();
    console.log(`[payments] rail watch: every facilitator's /supported is read every ${Math.round(watch.everyMs / 1000)} s (at most ${watch.readsPerHour} reads an hour each, a failed read waits longer, up to ${Math.round(watch.backoffMaxMs / 1000)} s); a configured rail one lists rejoins the offer, an offered rail none confirms leaves it`);
  }
  return withMcpTwins(withGuardedInit(vendorMw, init, httpServer), mcpVendorMw && withGuardedInit(mcpVendorMw, init, mcpHttpServer));
}

// ---- Settle first (src/settle-first.js) --------------------------------------
//
// @x402/express settles a verified payment after its handler answered. For a
// run the server arms (the settle breaker names the buyers, server.js the
// routes), the SAME settlement is made earlier, at the run's settle point,
// through the same resource server: every settle hook registered above runs
// once (the blocklist, the client-gone check, the authorization claim, the
// settle-sent mark, the fallback chain, the late-settlement book, the
// coverage release), with the payment and the requirement exactly as verify
// matched them. Nothing about the 402, the offer or the accepted requirement
// changes: the opt-in upfront flow is NOT declared on the wire, and a payment
// is settled for the amount it was signed for, once.
//
// Two pieces:
//   - the verified payment is kept on its request by an afterVerify hook
//     (the vendor holds it in a closure this module cannot read);
//   - httpServer.processSettlement, which the vendor calls after a handler
//     answered under 400, answers a request already settled here with that
//     settlement (its PAYMENT-RESPONSE headers), the way the vendor answers
//     its own before-handler settlement, and settles nothing a second time.
//     scripts/test-settle-first.js pins that one settle call is made.
// A handler answer of 400 or above after such a settlement is not settled by
// the vendor either way; the receipt the server put on the response at the
// settlement stays on it, and the charge is booked as owed (server.js).
/** Keep a payment that verified on its request (own, non-enumerable,
 *  src/verified-payment.js), for the settle point and the payer screen's
 *  records rule. Same request path as the client-gone hook
 *  (transportContext.request.adapter.req): if a vendor bump moves it, nothing
 *  is kept and every run settles after its handler, as before. */
export function registerVerifiedPaymentStash(server) {
  server.onAfterVerify((ctx) => {
    try {
      if (ctx?.result?.isValid !== true || !ctx.paymentPayload || !ctx.requirements) return;
      const req = ctx?.transportContext?.request?.adapter?.req;
      if (!req || typeof req !== "object") return;
      stashVerifiedPayment(req, { paymentPayload: ctx.paymentPayload, requirements: ctx.requirements, declaredExtensions: ctx.declaredExtensions, request: ctx.transportContext.request, payer: typeof ctx.result.payer === "string" ? ctx.result.payer : null });
    } catch { /* nothing kept: the run settles after its handler */ }
  });
  return server;
}
/** The namespaces of the networks a payment may settle first on: the x402
 *  `exact` rails, where the settled amount is the signed amount. */
export const SETTLE_FIRST_NAMESPACES = Object.freeze(["eip155", "solana", "algorand", "stellar"]);
/**
 * Can this request's payment be settled before its handler's upstream work?
 * Only an x402 payment this server verified on this request, on the `exact`
 * scheme (the settled amount is the amount signed, so settling earlier takes
 * exactly what settling later would): never `upto` or a payment channel
 * (their amount is named after the handler), never a Circle Gateway batched
 * payment (settled off chain by its own client and book), and never while
 * the settle function below is not installed. Returns the matched network
 * (CAIP-2) or null.
 */
export function settleFirstNetworkOf(req) {
  if (!settleFirstImpl) return null;
  return settleFirstNetworkFor(verifiedPaymentOf(req));
}
/** The same rule over a verified payment's own fields (`requirements`,
 *  `paymentPayload`), with no request: the matched network, or null. */
export function settleFirstNetworkFor(v) {
  if (!v || typeof v !== "object" || !v.requirements) return null;
  if (String(v.requirements.scheme || "").toLowerCase() !== "exact") return null;
  if (isGatewayBatchedPayment(v.paymentPayload) || isGatewayBatchedPayment(v.requirements)) return null;
  const network = String(v.requirements.network || "");
  return SETTLE_FIRST_NAMESPACES.includes(network.split(":")[0]) ? network : null;
}
/**
 * What kind of verified payment this request carries, for settle first:
 * "exact" (it can settle first: settleFirstNetworkOf), "upto" or "gateway"
 * (it cannot: option A asks such a wallet for an exact payment while settle
 * first applies to it), or null (nothing verified here, or another kind,
 * which is left as it was).
 */
export function settleFirstPaymentKindOf(req) {
  if (!settleFirstImpl) return null;
  return settleFirstPaymentKindFor(verifiedPaymentOf(req));
}
/** The same rule over a verified payment's own fields, with no request. */
export function settleFirstPaymentKindFor(v) {
  if (!v || typeof v !== "object" || !v.requirements) return null;
  if (isGatewayBatchedPayment(v.paymentPayload) || isGatewayBatchedPayment(v.requirements)) return "gateway";
  const scheme = String(v.requirements.scheme || "").toLowerCase();
  if (scheme === "upto") return "upto";
  return settleFirstNetworkFor(v) ? "exact" : null;
}
let exactOfferImpl = null;
/**
 * The route's own 402, as an unpaid request for it is answered (the vendor
 * builds it: the same accepts, extensions and Bazaar metadata), with every
 * plain `exact` accept moved to the front, `error` set to `errorCode`, and
 * the body `body`. For a request whose wallet must pay its run with an exact
 * payment (option A). Resolves { status, headers, body } or null when it
 * cannot be built (then the caller lets the run go on as before).
 */
export async function exactPaymentRequiredAnswer(req, { errorCode = "exact_payment_required", body = null } = {}) {
  if (!exactOfferImpl) return null;
  try { return await exactOfferImpl(req, { errorCode, body }); } catch { return null; }
}
let settleFirstImpl = null;
/**
 * Settle this request's verified payment now, before its handler's upstream
 * work. Resolves `{ settled: true, result, requirements, paymentPayload,
 * headers }` (headers: the PAYMENT-RESPONSE receipt to put on the response),
 * or `{ settled: false, response }` with the settle-failure answer the vendor
 * would have sent after the handler (status, headers, body). Never throws.
 */
export async function settleVerifiedPaymentFirst(req) {
  if (!settleFirstImpl) return { settled: false, response: null };
  return settleFirstImpl(req);
}
const SETTLE_ONCE_ECHO = Symbol("agent402.settleOnceEcho");
/** Whether an HTTP resource server answers a settled-first payment's
 *  after-handler settlement from its settle point (installSettleOnceEcho). */
export function hasSettleOnceEcho(httpServer) {
  return !!httpServer && httpServer[SETTLE_ONCE_ECHO] === true;
}
/**
 * The after-handler settlement of a payment this request already settled at
 * its settle point answers that settlement (the vendor's own shape for a
 * completed before-handler settlement) and never calls the facilitator again.
 * Returns the server.
 */
export function installSettleOnceEcho(httpServer) {
  if (hasSettleOnceEcho(httpServer)) return httpServer;
  const settleNow = httpServer.processSettlement.bind(httpServer);
  httpServer.processSettlement = async function settleOnceProcessSettlement(paymentPayload, requirements, declaredExtensions, transportContext, settlementOverrides, beforeHandlerSettlement, phase) {
    const early = phase === "before-handler" ? null : settledFirstOf(transportContext?.request?.adapter?.req);
    if (early && early.paymentPayload === paymentPayload && early.result?.success === true) {
      return { ...early.result, success: true, headers: httpServer.createSettlementHeaders(early.result), requirements: early.requirements };
    }
    return settleNow(paymentPayload, requirements, declaredExtensions, transportContext, settlementOverrides, beforeHandlerSettlement, phase);
  };
  Object.defineProperty(httpServer, SETTLE_ONCE_ECHO, { value: true });
  return httpServer;
}
function installSettleFirst(httpServer) {
  // The settle point itself calls the facilitator: the unwrapped settlement.
  const settleNow = Object.getPrototypeOf(httpServer).processSettlement.bind(httpServer);
  exactOfferImpl = async (req, { errorCode, body }) => {
    const v = verifiedPaymentOf(req);
    const ctx = v?.request;
    if (!ctx || !ctx.adapter) return null;
    // The request as an unpaid one: no payment header, read as an API caller.
    const adapter = Object.create(ctx.adapter);
    adapter.getHeader = (name) => {
      const n = String(name || "").toLowerCase();
      return n === "payment-signature" || n === "x-payment" ? undefined : ctx.adapter.getHeader(name);
    };
    adapter.getAcceptHeader = () => "application/json";
    const out = await httpServer.processHTTPRequest({ ...ctx, adapter });
    const r = out?.type === "payment-error" ? out.response : null;
    const name = r?.headers ? Object.keys(r.headers).find((k) => k.toLowerCase() === "payment-required") : null;
    if (!r || !name) return null;
    const offer = decodePaymentRequiredHeader(r.headers[name]);
    const accepts = Array.isArray(offer?.accepts) ? offer.accepts : [];
    const plainExact = (a) => String(a?.scheme || "").toLowerCase() === "exact" && !isGatewayBatchedPayment(a);
    if (!accepts.some(plainExact)) return null;
    const ordered = [...accepts.filter(plainExact), ...accepts.filter((a) => !plainExact(a))];
    const headers = { ...r.headers, [name]: encodePaymentRequiredHeader({ ...offer, error: errorCode, accepts: ordered }) };
    return { status: 402, headers, body: body && typeof body === "object" ? body : { error: errorCode } };
  };
  settleFirstImpl = async (req) => {
    const v = verifiedPaymentOf(req);
    if (!v) return { settled: false, response: null };
    let out;
    try {
      out = await settleNow(v.paymentPayload, v.requirements, v.declaredExtensions, { request: v.request }, undefined, undefined, "before-handler");
    } catch (error) {
      // The vendor's own two answers for a settle that threw.
      if (error instanceof FacilitatorResponseError) return { settled: false, response: { status: 502, headers: {}, body: { error: error.message } } };
      console.error(error);
      return { settled: false, response: { status: 402, headers: {}, body: { error: "settlement_failed" } } };
    }
    if (!out || out.success !== true) return { settled: false, response: out?.response || { status: 402, headers: {}, body: { error: "settlement_failed" } } };
    const { headers, requirements, ...result } = out;
    return { settled: true, result, requirements, paymentPayload: v.paymentPayload, headers: headers || {} };
  };
}

/**
 * WALLET_BLOCKLIST enforcement — the teeth behind /terms' "we may refuse
 * service to any wallet".
 *
 * WALLET_BLOCKLIST is a comma-separated list of wallet addresses (EVM 0x…,
 * Solana base58, Stellar G…, Algorand base32 — same alphabet
 * normalizePayerAddress accepts). Read at CALL time (same convention as the
 * memory quotas), so a Railway variable update takes effect on the next
 * restart with no code change.
 *
 * Enforcement point is a beforeSettle abort: the hook runs after verify but
 * BEFORE the facilitator settles, so a blocked wallet is never charged — the
 * buyer gets the standard settle-failure 402 whose receipt carries
 * errorReason "wallet_blocked" (which the tally middleware records as a
 * settle_failed event, so blocks are visible in PostHog).
 *
 * NON-EVM PAYER ENRICHMENT (2026-08-16): beforeSettle only ever receives the
 * raw, UNVERIFIED client payload (@x402/core's settlePayment() builds its own
 * { paymentPayload, ... } context straight from the caller's argument — it
 * never carries the verify() result). For SVM/Stellar/AVM's exact schemes the
 * payer is never on that raw payload at all — it's derived by decoding the
 * signed transaction, and only appears as a `payer` field on the verify
 * RESULT (confirmed directly against the installed SDKs: @x402/svm, /stellar
 * and /avm's facilitator verify() all return `{ isValid: true, payer }`).
 * Before this fix, blockedPayerFromPayload only ever matched EVM's
 * signature-covered authorization.from — a blocked wallet trivially evaded
 * the ban by paying on Solana, Stellar, or Algorand instead.
 * registerWalletBlocklistPayerEnrichment below closes that gap the only way
 * @x402/core's hook API allows: onAfterVerify DOES receive the verify result,
 * but can't itself abort settlement (a thrown/rejecting hook there is caught
 * and only logged - see runAfterVerifyHooks). So it stashes the verified
 * payer directly onto the SAME paymentPayload object instance that
 * beforeSettle will receive moments later in the same request (verifyPayment
 * and settlePayment both build their context from the exact object reference
 * passed in by the caller - never a clone - so this is safe, request-scoped,
 * and needs no external cache/keying).
 */
export function blockedPayerFromPayload(paymentPayload) {
  // WALLET_BLOCKLIST and the wallets blocked at run time
  // (src/wallet-blocklist-extra.js: a wallet on a child-safety event the
  // operator marked reported), read by the one helper every rail shares.
  return blockedWalletAmong([
    paymentPayload?.payload?.authorization?.from, // EVM exact scheme (signature-covered)
    paymentPayload?.payload?.payer,
    paymentPayload?.payer,
    paymentPayload?.__verifiedPayer, // SVM/Stellar/AVM — see registerWalletBlocklistPayerEnrichment
  ]);
}

/** Refuse an Arc contract-wallet signature on any route not in `okRoutes`
 *  ("METHOD /path" keys). Before verification, so no RPC call is made and the
 *  buyer gets a 402 that names the reason. */
export const ARC_CONTRACT_WALLET_ROUTE_REASON = "contract_wallet_not_accepted_on_this_route";
export const ARC_CONTRACT_WALLET_RATE_REASON = "contract_signature_rate_limited";

/**
 * May a contract wallet pay this catalog route? Only where a payment that
 * fails at settlement costs us nothing beyond CPU: not identity-bound (the
 * caller is keyed on `from`), not a route that spends one of our wallets or
 * runs long composite work before settlement (spendsBeforeSettlement), not one
 * whose effect outlives the answer (hasLastingEffect: memory writes, attest,
 * feedback, the router tiers, seller-payability, flights), and not the /v1
 * model gateway or a metered (quoted) route. A wallet whose isValidSignature
 * passes in simulation can still fail on chain, and a fresh counterfactual
 * address per payment dodges per-payer breakers, so only work we can lose
 * for free is offered to it.
 */
export function contractWalletEligible(route, item) {
  if (!item || typeof route !== "string") return false;
  const path = route.split(" ")[1] || "";
  if (item.identityBound || isIdentityBoundRoute(item)) return false;
  if (spendsBeforeSettlement(item) || item.longRunning || isLongRunningSlug(item.slug)) return false;
  if (defHasLastingEffect(item)) return false;
  if (path.startsWith("/v1/") || path === "/v1") return false;
  if (typeof item.quote === "function" || typeof item.tierQuote === "function" || item.metered) return false;
  if (item.modelBacked) return false;
  return true;
}

/** Bounds on contract-signature verification, so junk payloads cannot amplify
 *  into RPC load: per client IP and per claimed payer per minute (shared
 *  across replicas when the shared store is on), refused fail-closed when the
 *  store cannot count. */
export const CONTRACT_VERIFY_PER_IP_PER_MIN = () => Math.max(1, Number(process.env.ARC_CONTRACT_VERIFY_PER_IP_PER_MIN) || 20);
export const CONTRACT_VERIFY_PER_PAYER_PER_MIN = () => Math.max(1, Number(process.env.ARC_CONTRACT_VERIFY_PER_PAYER_PER_MIN) || 10);
export async function contractVerifyAllowed(req, payer, { now = Date.now(), counter = shared } = {}) {
  const minute = Math.floor(now / 60_000);
  // The client address as limiterKey reads it: an IPv6 /64 is one client.
  const ip = limiterKey(String(req?.ip || req?.socket?.remoteAddress || "unknown").slice(0, 64));
  try {
    const a = await counter.counterAdd("arc-cw-ip", `${ip}:${minute}`, 1, 120_000, { now });
    const b = await counter.counterAdd("arc-cw-payer", `${String(payer || "").toLowerCase()}:${minute}`, 1, 120_000, { now });
    if (!a?.ok || !b?.ok) return false;
    return a.value <= CONTRACT_VERIFY_PER_IP_PER_MIN() && b.value <= CONTRACT_VERIFY_PER_PAYER_PER_MIN();
  } catch { return false; }
}

// A throw anywhere in the gate refuses the payment (before verification, so
// nothing is charged): an unchecked contract wallet never reaches a route.
export function registerArcContractWalletRouteGate(server, okRoutes, { counter = shared, now = () => Date.now() } = {}) {
  server.onBeforeVerify(refusingHook(HOOK_NAMES.arcContractWalletGate, async (ctx) => {
    if (ctx?.requirements?.network !== ARC_CAIP2) return undefined;
    if (!(await isContractWalletPayment(ctx?.paymentPayload))) return undefined;
    const req = ctx?.transportContext?.request?.adapter?.req;
    const key = req ? `${String(req.method || "").toUpperCase()} ${req.path || ""}` : "";
    if (!okRoutes.has(key)) {
      return {
        abort: true,
        reason: ARC_CONTRACT_WALLET_ROUTE_REASON,
        message: "This route takes an EOA signature only (it keys the caller on the paying address, spends before settlement, or has a lasting effect); a contract-wallet payment is not accepted here. Nothing was charged.",
      };
    }
    if (!(await contractVerifyAllowed(req, ctx?.paymentPayload?.payload?.authorization?.from, { now: now(), counter }))) {
      return {
        abort: true,
        reason: ARC_CONTRACT_WALLET_RATE_REASON,
        message: "Too many contract-wallet signature checks from this client or for this wallet in the last minute. Nothing was charged; retry shortly or pay from an EOA.",
      };
    }
    return undefined;
  }, {
    reason: ARC_CONTRACT_WALLET_CHECK_FAILED,
    message: "The contract-wallet check could not run for this payment. Nothing was charged; retry shortly or pay from an EOA.",
  }));
  return server;
}

export function registerWalletBlocklistPayerEnrichment(server) {
  server.onAfterVerify((ctx) => {
    const payer = ctx?.result?.payer;
    const payload = ctx?.paymentPayload;
    if (payer && payload && !payload.payload?.authorization?.from) {
      try {
        payload.__verifiedPayer = payer;
      } catch {
        /* non-extensible payload object — blocklist just won't cover this one payment */
      }
    }
  });
}

/** The returning-wallet settle check (src/returning-wallet.js): a discounted
 *  request settles only for the wallet it was quoted for. A throw refuses the
 *  settle too (the buyer is not charged). */
export function registerReturningWalletSettleHook(server) {
  server.onBeforeSettle(refusingHook(HOOK_NAMES.returningWallet, (ctx) => {
    const d = returningWalletSettleDecision(ctx);
    if (!d) return;
    console.warn(`[payments] returning-wallet price refused before settlement: the payer is not the wallet it was quoted for (${ctx?.requirements?.network})`);
    return { abort: true, reason: d.reason, message: "This payment was signed for a returning-wallet price by a wallet other than the one it was quoted for, so it was not settled. Nothing was charged; request the resource again for the list price." };
  }, {
    reason: RETURNING_WALLET_MISMATCH,
    message: "The returning-wallet check could not run for this payment, so it was not settled. Nothing was charged; retry shortly.",
  }));
}

/** The cheaper-retry settle check (src/cheaper-retry.js): a discounted request
 *  settles only for the token's payer and only once per token. A throw or a
 *  store that cannot answer refuses the settle (the buyer is not charged). */
export function registerCheaperRetrySettleHook(server) {
  const refusal = (d, ctx) => {
    if (!d) return undefined;
    console.warn(`[payments] cheaper retry refused before settlement: ${d.reason} (${ctx?.requirements?.network})`);
    return { abort: true, reason: d.reason, message: d.reason === CHEAPER_RETRY_MISMATCH
      ? `This payment was signed for a cheaper retry by a wallet other than the one the retry token was given to, so it was not settled. ${NOT_CHARGED} Request the resource again for the list price.`
      : `This retry token was already used, so this payment was not settled. ${NOT_CHARGED} Request the resource again for the list price.` };
  };
  server.onBeforeSettle(refusingHook(HOOK_NAMES.cheaperRetry, (ctx) => {
    const d = cheaperRetrySettleDecision(ctx);
    return d && typeof d.then === "function" ? d.then((v) => refusal(v, ctx)) : refusal(d, ctx);
  }, {
    reason: CHEAPER_RETRY_MISMATCH,
    message: `The cheaper-retry check could not run for this payment, so it was not settled. ${NOT_CHARGED} Retry shortly.`,
  }));
}

// A throw refuses the settlement (the buyer is not charged): a payer the
// blocklist could not be read for is never settled.
export function registerWalletBlocklistHook(server) {
  registerWalletBlocklistPayerEnrichment(server);
  server.onBeforeSettle(refusingHook(HOOK_NAMES.walletBlocklist, (ctx) => {
    const blocked = blockedPayerFromPayload(ctx?.paymentPayload);
    if (!blocked) return;
    console.warn(`[payments] BLOCKED wallet refused before settlement: ${blocked} (${ctx?.requirements?.network})`);
    return {
      abort: true,
      reason: "wallet_blocked",
      message: "This wallet is blocked for terms-of-service violations (see https://agent402.tools/terms). Contact help@agent402.tools.",
    };
  }, {
    reason: WALLET_CHECK_FAILED,
    message: "The wallet check could not run for this payment, so it was not settled. Nothing was charged; retry shortly.",
  }));
}

/**
 * A buyer whose connection closed before the first response byte is not
 * charged while the request holds a granted forgiveness ticket
 * (src/hangup-settlement.js, src/hangup-forgiveness.js). @x402/express decides
 * whether to settle from res.statusCode alone and never asks whether the
 * buyer is still there, so this hook asks: an abort here makes @x402/core throw SettleError(400)
 * BEFORE any facilitator call, which means onSettleFailure and the
 * PayAI/Solvador fallback never run and nothing can settle twice (the same
 * path the wallet blocklist rides). The vendor then answers 402 with a
 * success:false receipt, and the hang-up recorder books no debt from it. It
 * covers exact and upto, and the MPP evm shim, which is x402 underneath.
 *
 * Vendor-shape dependency: the request reaches the hook as
 * transportContext.request.adapter.req (@x402/express builds
 * `{ request: context, ... }` with an ExpressAdapter holding `this.req`;
 * scripts/test-hangup-settlement.js pins it). If a bump moves it, `req` is
 * undefined and the payment settles as before, with the charge booked as owed
 * by the hang-up hook: never a silent free run.
 */
// A throw passes: the payment settles as it does with no ticket, and the
// hang-up hook books an undelivered charge as owed. Refusing here would hand
// out the handler's run unpaid on every failure of this check.
export function registerNonceShapeHook(server) {
  server.onBeforeVerify(refusingHook(HOOK_NAMES.nonceShape, (ctx) => {
    const field = paymentNonceShapeRefusal(ctx?.paymentPayload);
    if (!field) return;
    const message = `This payment's ${field} is not in its signed form (an EIP-3009 nonce is 32 bytes as 0x hex; a Permit2 nonce is a decimal integer). ${NOT_CHARGED} Sign the payment again with the nonce as the scheme defines it.`;
    // The core keeps only the reason code: the words reach the buyer through
    // the verify hint, as the upto gas checks' do.
    try { rememberNonceHint(ctx?.paymentPayload, { reason: "invalid-payment-nonce", retry: "rebuild-payment", hint: message }); } catch { /* the words never decide a payment */ }
    return { abort: true, reason: NONCE_SHAPE_REASON, message };
  }, { reason: NONCE_SHAPE_REASON, message: `This payment's nonce could not be read. ${NOT_CHARGED}` }));
}

export function registerClientGoneSettleHook(server) {
  server.onBeforeSettle(passingHook(HOOK_NAMES.clientGone, (ctx) => {
    const req = ctx?.transportContext?.request?.adapter?.req;
    // No ticket (budget spent, or a route that never reserved one): settle as
    // usual; the hang-up hook books the undelivered charge as owed.
    if (!req || !chargeCancelledForClientGone(req)) return;
    return { abort: true, reason: "client_disconnected", message: CLIENT_GONE_TEXT };
  }));
}

/**
 * A settled run leaves the in-flight cover's ledger at SETTLEMENT, not when
 * its response ends (src/inflight-cover.js): once the facilitator reports
 * success the payment is off the wallet, and a slow response body must not
 * keep counting it against the balance a concurrent run is judged on. Only a
 * success result releases; a failed or aborted settlement keeps the run
 * counted until its response ends. Same request path as the client-gone hook
 * (transportContext.request.adapter.req); if a vendor bump moves it, the
 * response-end release still applies.
 */
export function registerInflightCoverSettleHook(server) {
  server.onAfterSettle((ctx) => releaseCoverOnSettled(ctx, ctx?.result));
}

/**
 * The one release every successful settlement path calls. The vendor fires
 * afterSettle only for a settlement the facilitator client itself returned as
 * a success; a settlement RECOVERED by an onSettleFailure hook (the
 * PAYMENT_SETTLE_FALLBACK chain below) is returned straight to the middleware
 * with no afterSettle, so that hook calls this itself. The Stellar
 * confirm/fallback runs INSIDE its facilitator client's settle(), so it
 * reaches afterSettle like any other success. Idempotent: a run releases once
 * (markCoveredRunSettled), whichever signal arrives first, and the
 * response-end release after it is a no-op.
 */
export function releaseCoverOnSettled(ctx, result) {
  if (result?.success !== true) return false;
  // What the settlement took, when the result says (a settle under a ceiling
  // takes less than the ceiling); the coverage ledger falls back to the
  // payment's own amount.
  const took = typeof result?.amount === "string" && /^\d{1,78}$/.test(result.amount) ? result.amount : null;
  try { return markCoveredRunSettled(ctx?.transportContext?.request?.adapter?.req, took); } catch { return false; /* never break a settlement */ }
}

/**
 * What every settlement RECOVERED by an onSettleFailure hook does in place of
 * the afterSettle hooks the vendor skips for it: the in-flight cover's release
 * and the sponsored approval's booking (src/upto-gas-budget.js). Each is
 * idempotent, so a path the vendor also reaches books once.
 */
export function settledByRecovery(ctx, result) {
  releaseCoverOnSettled(ctx, result);
  if (result?.success === true) uptoGasBookRecovered(ctx, result);
}

/**
 * Make facilitator verify/settle failures LOUD — and optionally auto-recover a
 * failed settlement via PayAI.
 *
 * Why this exists: the @x402 middleware turns a facilitator verify/settle
 * failure into a bare `402` with an EMPTY body and logs NOTHING. So when CDP
 * started returning `402 payment-method-required` on settle (its account-level
 * billing gate — a valid payment method must be on the CDP account once the
 * free settlement tier is used), buyers saw ordinary-looking empty 402s, the
 * server printed nothing, and Base revenue silently went to zero with no error
 * anywhere. verify() is free and kept returning isValid:true, so every check
 * that looked at verification looked healthy. These hooks surface the network +
 * the facilitator's actual reason (and correlationId/errorLink) in the server
 * log, turning that class of outage into a seconds-long diagnosis.
 *
 * PAYMENT_SETTLE_FALLBACK=true (default OFF) additionally re-settles through a
 * fallback CHAIN - Solvador first on the networks its live /supported
 * advertises (when SOLVADOR_KEY is set), then PayAI on the networks IT can
 * settle, then Solvador as the ungated last resort elsewhere - when the primary
 * facilitator rejects settlement BEFORE broadcasting (an HTTP 402, or a
 * billing refusal on our facilitator account; see isPreBroadcastSettleRejection). Never on a timeout/5xx, where the settler may already have broadcast;
 * that rule applies between fallbacks too, so a Solvador timeout stops the
 * chain rather than risking a double-charge via PayAI. Order decided
 * 2026-09-18 on each facilitator's published settlement pricing, so the
 * fallback that runs first is the cheaper one. A facilitator is still skipped on a network it
 * cannot settle (Celo/Monad/Robinhood reach Solvador only). Left off by
 * default so Base stays purely on CDP (Bazaar discovery + fee-free settlement)
 * unless the operator opts into never-miss-a-sale behavior.
 */
/** Networks PayAI can settle (from its live /supported, 2026-07-27). A fallback
 *  attempt on a network the facilitator cannot settle is a guaranteed error —
 *  worse than useless, because a network-level failure STOPS the fallback chain
 *  (it is indistinguishable from "may have broadcast"). So PayAI is skipped
 *  outright for networks it does not serve, sending Celo/Monad/Robinhood
 *  straight to Solvador. Solvador gets no allowlist: it is always last, so a
 *  wasted attempt there cannot mask a viable fallback behind it. */
const PAYAI_SETTLE_NETWORKS = new Set([
  "eip155:8453", "eip155:137", "eip155:42161", "eip155:43114",
  "eip155:1329", "eip155:196", "eip155:1187947933", "eip155:324705682",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
]);

/** Networks Solvador advertises `exact` on (its live /supported, read 2026-09-18:
 *  Base, Arbitrum, Optimism, Polygon, Avalanche, Celo, Linea, Unichain, World,
 *  Monad, Robinhood, Solana mainnet; near/xrpl/starknet omitted - we offer none).
 *  Solvador is tried FIRST on these, so it needs the same allowlist discipline
 *  PayAI has: a wasted attempt on a network it cannot settle would STOP the
 *  chain (a network-level failure is indistinguishable from "may have
 *  broadcast") and mask the PayAI attempt behind it. Off this list Solvador
 *  keeps its old ungated last-resort slot, where a wasted attempt masks nothing. */
const SOLVADOR_SETTLE_NETWORKS = new Set([
  "eip155:8453", "eip155:42161", "eip155:10", "eip155:137", "eip155:43114",
  "eip155:42220", "eip155:59144", "eip155:130", "eip155:480", "eip155:143", "eip155:4663",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
]);

export function fallbackCandidatesFor(network, payAiClient, solvadorClient, overrides = null) {
  // A network whose primary is Solvador names its own fallbacks: retrying the
  // facilitator that just refused would only repeat the refusal.
  // An override may be a function, read at each settle (a list the boot check
  // may still shorten).
  if (overrides && Object.hasOwn(overrides, network)) {
    const o = overrides[network];
    return [...(typeof o === "function" ? o() : o)];
  }
  const out = [];
  const solvadorAdvertises = !!solvadorClient && SOLVADOR_SETTLE_NETWORKS.has(network);
  if (solvadorAdvertises) out.push({ name: "Solvador", client: solvadorClient });
  if (payAiClient && PAYAI_SETTLE_NETWORKS.has(network)) out.push({ name: "PayAI", client: payAiClient });
  if (solvadorClient && !solvadorAdvertises) out.push({ name: "Solvador", client: solvadorClient });
  return out;
}

/**
 * Keeps `confirmed` (read at each settle by lastResortFallbackOverrides) equal
 * to the networks of `wanted` that the client's latest /supported lists exact
 * for. Each refresh recomputes the set in place, so a chain the facilitator
 * stops listing stops being tried and one it lists again comes back. A refresh
 * that fails empties the set (fail closed, as Arc's own /supported guard drops
 * Arc on a failed read) and is retried after `retryMs`; an answer is re-read
 * after `refreshMs`. Only a change is logged.
 */
export function circleEvmSupportedWatch({ client, wanted, confirmed, refreshMs = 10 * 60_000, retryMs = 120_000, log = console.log, warn = console.warn, label = CIRCLE_EVM_LABEL }) {
  let timer = null;
  let stopped = false;
  let last = null; // the last logged state: a set key, or "failed"
  const schedule = (ms) => {
    if (stopped) return;
    timer = setTimeout(() => { refresh().catch(() => {}); }, ms);
    timer.unref?.();
  };
  const refresh = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    let sup;
    try {
      sup = await client.getSupported();
    } catch (e) {
      confirmed.clear();
      // Only our own reason code is printed (src/circle-facilitator.js).
      if (last !== "failed") warn(`WARNING: ${label} /supported failed (${String(e?.reason || "error").slice(0, 40)}); not tried until it answers (re-checked in the background)`);
      last = "failed";
      schedule(retryMs);
      return [...confirmed];
    }
    const listed = new Set((Array.isArray(sup?.kinds) ? sup.kinds : []).filter((k) => k?.scheme === "exact").map((k) => k?.network));
    confirmed.clear();
    for (const n of wanted) if (listed.has(n)) confirmed.add(n);
    const key = [...confirmed].join(",");
    if (key !== last) {
      const missing = wanted.filter((n) => !confirmed.has(n));
      log(`${label}: last settle fallback on ${[...confirmed].join(", ") || "(none)"}${missing.length ? `; not listed for ${missing.join(", ")}, never tried there` : ""}`);
    }
    last = key;
    schedule(refreshMs);
    return [...confirmed];
  };
  return {
    refresh,
    start() { refresh().catch(() => {}); return this; },
    stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; },
  };
}

/**
 * The reconcile pass's status reader (src/circle-pending.js calls it with a
 * paymentId only). One status client reads every booked network, so each
 * answer is bound to the network its entry was booked on: an answer naming
 * another network, or an id booked on more than one network, reads as
 * unreadable (null), never as completed.
 */
export function circlePendingStatusReader(client, listEntries) {
  return async (paymentId) => {
    const nets = new Set((listEntries() || []).filter((e) => e?.paymentId === paymentId).map((e) => e.network));
    if (nets.size !== 1) return null;
    return client.paymentStatus(paymentId, { network: [...nets][0] });
  };
}

/**
 * Reads each listed facilitator's /supported at once (a timeout per read, one
 * retry after a short pause, as the boot guard does) and answers the index of
 * the first, in list order, whose answer lists exact on `network`; -1 when
 * none does. `results[i]` holds each read: { supported, confirmed, error }.
 */
export async function firstConfirmedFacilitator(entries, { network, timeoutMs = 6000, retryMs = 2000 } = {}) {
  const readOnce = (client) => Promise.race([
    Promise.resolve().then(() => client.getSupported()),
    new Promise((_, reject) => { const t = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs); t.unref?.(); }),
  ]);
  const results = await Promise.all((entries || []).map(async ({ client }) => {
    let error = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const supported = await readOnce(client);
        const kinds = Array.isArray(supported?.kinds) ? supported.kinds : [];
        return { supported, confirmed: kinds.some((k) => String(k?.scheme || "").toLowerCase() === "exact" && k?.network === network), error: null };
      } catch (e) {
        error = String(e?.message || e).slice(0, 140);
        // Not unref'd: this read is part of boot, and the process waits for it.
        if (attempt === 1) await new Promise((r) => setTimeout(r, retryMs));
      }
    }
    return { supported: null, confirmed: false, error };
  }));
  return { index: results.findIndex((r) => r.confirmed), results };
}

/** The next getSupported() call on `client` answers `supported` (read a
 *  moment ago); every later call fetches as before. */
function primeSupportedOnce(client, supported) {
  if (!client || !supported || typeof client.getSupported !== "function") return;
  const orig = client.getSupported.bind(client);
  let primed = true;
  client.getSupported = async (...a) => {
    if (primed) { primed = false; return supported; }
    return orig(...a);
  };
}

/**
 * The boot /supported check of an operator-listed settle fallback. One whose
 * /supported answers with exact on `network` is confirmed (f.confirmed, then
 * onConfirm); one that answers without it could only fail, so it is dropped
 * loudly (onDrop) and never tried. One that cannot be reached is not tried yet
 * and is asked again every `recheckMs` until it answers.
 */
export function confirmListedFallback(f, { network, chain, listName, recheckMs, onConfirm = () => {}, onDrop = () => {}, log = console.log, warn = console.warn }, attempt = 0) {
  return Promise.resolve().then(() => f.client.getSupported()).then((sup) => {
    const kinds = Array.isArray(sup?.kinds) ? sup.kinds : [];
    if (kinds.some((k) => k?.scheme === "exact" && k?.network === network)) {
      f.confirmed = true;
      onConfirm(f);
      if (attempt) log(`${chain}: ${f.name} confirmed for the settle fallback`);
      return;
    }
    onDrop(f);
    warn(`WARNING: ${f.name} does not advertise exact on ${network} - dropped from ${listName} settle fallback`);
  }).catch((e) => {
    if (attempt === 0) warn(`WARNING: ${f.name} unreachable (${String(e?.message || e).slice(0, 120)}); not tried until its /supported answers (re-checked in the background)`);
    setTimeout(() => confirmListedFallback(f, { network, chain, listName, recheckMs, onConfirm, onDrop, log, warn }, attempt + 1), recheckMs).unref?.();
  });
}

/**
 * Settle-fallback overrides that append one settler AFTER a network's default
 * chain (fallbackCandidatesFor), on each of `networks`, while `confirmed`
 * (read at each settle) holds that network. It never replaces or reorders an
 * earlier candidate, and the hook reaches it only past the same double-settle
 * gate as every other fallback: each earlier settler must have refused
 * before broadcasting.
 */
export function lastResortFallbackOverrides({ networks, payAiClient, solvadorClient, last, confirmed }) {
  const out = {};
  for (const n of networks) {
    out[n] = () => [...fallbackCandidatesFor(n, payAiClient, solvadorClient), ...(confirmed.has(n) ? [last] : [])];
  }
  return out;
}


// CONFIGURED vs ACTUALLY OFFERED, queryable.
//
// The drop-don't-break guards and the reachability gate below both do the right
// thing: a rail nobody can settle is removed from the offer so the other chains
// keep earning. What neither leaves behind is an ANSWER to "why are we serving
// 11 when we configured 12?" - that lived only in a boot log, and on
// 2026-08-01 the gap went unnoticed for hours while paid revenue was $0.
//
// This records the two sets at the moment the offer is finalised, so
// GET /api/rails can report the difference. Read-only: it observes the
// decision, it never influences it.
let railsConfigured = [];
// The Lightning half of the cap report: whether a route's 402 gets the x402
// lnbtc entry (set by server.js where the Lightning rail is built; false while
// it is off). Setting it after the paywall is built runs the report again.
let lnbtcRouteOffered = () => false;
let refreshCapDropsNow = null;
export function setCapDropLnbtcRoutes(fn) {
  lnbtcRouteOffered = typeof fn === "function" ? fn : () => false;
  return refreshCapDropsNow ? refreshCapDropsNow() : null;
}
/** A network's public name for the cap report ("optimism", "lightning"). */
export function capDropNetworkName(caip2) {
  const id = String(caip2 || "");
  if (id.startsWith("lnbtc:")) return "lightning";
  return Object.keys(NETWORKS).find((n) => NETWORKS[n] === id) || id;
}
export { capDropReport };
let railsOffered = [];
// Why a rail the boot read dropped is not offered, by CAIP-2: probe-timeout
// (our read got no answer within our limit), read-failed (the facilitator or
// the connection answered with an error) or not-advertised (it answered
// without the network). A rail some other guard dropped (a missing key or URL)
// has no entry and reads "config".
let railDropWords = new Map();
// The Circle Gateway batched option as asked for at boot: { configured,
// dropped: [{ network, reason }] }, null while the option is off.
let gatewayBatchedStatus = null;
// The background re-read of rails dropped on a failed boot /supported read
// (src/rail-recheck.js), and who is told when one rejoins the offer.
let railRecheck = null;
// The scheduled /supported watch over every routing facilitator
// (src/rail-watch.js), null while it is off.
let railWatch = null;
const railsChangedListeners = [];
/** Run fn(caip2, { offered }) each time a rail joins or leaves the live offer
 *  after boot (a restore, or the rail watch dropping it). */
export function onRailRestored(fn) { if (typeof fn === "function") railsChangedListeners.push(fn); }
/** /api/gateway-status `railWatch`: off (no watch: free mode, an offline boot
 *  or X402_RAIL_WATCH_MS=off), ok, dropped, unread (src/rail-watch.js). */
export function railWatchStatus() {
  if (!railWatch) return { status: "off" };
  try { return { status: railWatch.status() }; } catch { return { status: "unknown" }; }
}
let railsOfferFinal = false;
/** The offered network names in configured order (primary first), or null
 *  before the paywall has finalized its offer (free mode, early boot). */
export function offeredNetworkNames() { return railsOfferFinal ? [...railsOffered] : null; }
const PRIMARY_DROP_VARIABLES = { bnb: "BNB_RAIL", ink: "INK_FACILITATOR_URL", robinhood: "ROBINHOOD_FACILITATOR_URL", monad: "MONAD_FACILITATOR_URL", celo: "CELO_FACILITATOR_URL", arc: "CIRCLE_FACILITATOR_API_KEY" };
export function primaryNotOfferedWarning(configured, named) {
  const v = PRIMARY_DROP_VARIABLES[configured];
  return `WARNING: NETWORK is \`${configured}\` but \`${configured}\` is not offered (${v ? `${v} is unset or incomplete` : "its facilitator configuration is incomplete; see the drop warning above"}) - public surfaces name \`${named}\` as the primary network. Set ${v || "the missing facilitator configuration"} or change NETWORK.`;
}
let offeredNetworkKeys = new Set();
// The facilitator clients + labels as built (module-level copy, operator
// diagnostics only). CDP's facilitator table has grown (Polygon, Arbitrum,
// Solana, World) and CDP is FIRST in facilitatorClients, so it may now be
// settling chains the boot log's labels attribute to PayAI; /supported needs
// a JWT, so the only way to know what prod's clients advertise is to ask the
// clients themselves. This feeds GET /__operator/facilitators.json.
// Does serving this resource cost us anything at a third party? Compute-payable
// is the server's own answer to that question (PoW-eligible == makes no external
// call), and it is enforced, not asserted: test-free-tier-egress.js drives every
// one of them under an egress-recording preload and requires zero attributed
// egress. Unknown route -> treated as costly, because the failure we are
// avoiding is spending money we cannot bill for.
let _computePayablePaths = null;
export function setComputePayablePaths(paths) { _computePayablePaths = paths instanceof Set ? paths : new Set(paths || []); }
/** A pure-CPU route (PoW-eligible: no egress, key, model or paid upstream,
 *  proven by test-free-tier-egress). False when the set was never published. */
export function isComputePayablePath(path) {
  return !!_computePayablePaths && _computePayablePaths.has(String(path || ""));
}
function isFreeToServe(resource) {
  if (!_computePayablePaths || !_computePayablePaths.size) return false;
  try { return _computePayablePaths.has(new URL(String(resource)).pathname); } catch { return false; }
}

const VERIFY_FAILOVER = String(process.env.VERIFY_FAILOVER || "").toLowerCase();
let facilitatorRegistry = [];
let facilitatorFirstTriedByNetwork = new Map();
/** { "eip155:8453": "CDP (Base)", ... }: the facilitator @x402 tries first per
 *  network, from the boot /supported probe. Labels only. Empty before the probe. */
// A network a facilitator lists is named here only while this server offers
// it (CAIP-2 id or v1 name): a gated rail, a testnet or a chain this
// deployment does not accept is left out, like every other runtime surface.
export function facilitatorsByNetworkPublic() {
  return Object.fromEntries([...facilitatorFirstTriedByNetwork].filter(([n]) => offeredNetworkKeys.has(n)));
}
export async function facilitatorSupportReport() {
  return Promise.all(facilitatorRegistry.map(async ({ label, client }) => {
    try {
      const s = await client.getSupported();
      const kinds = Array.isArray(s?.kinds) ? s.kinds : [];
      return {
        label,
        networks: [...new Set(kinds.filter((k) => k?.scheme === "exact").map((k) => k.network))],
        kinds: kinds.map((k) => ({ scheme: k.scheme, network: k.network, x402Version: k.x402Version })),
        extensions: Array.isArray(s?.extensions) ? s.extensions : [],
      };
    } catch (e) {
      return { label, error: String(e?.message || e).slice(0, 200) };
    }
  }));
}
/** The reason word of a configured rail that is not offered (null when it is):
 *  probe-timeout (our boot read got no answer within our limit; says nothing
 *  about the facilitator), read-failed (the facilitator or the connection
 *  answered /supported with an error), not-advertised (the facilitator
 *  answered without the network), or config (another guard dropped it: a
 *  missing key or URL; the boot log names which). */
export const RAIL_REASON_WORDS = Object.freeze(["probe-timeout", "read-failed", "not-advertised", "config"]);
function railReasonWord(caip2) {
  const outcome = railRecheck?.outcomeOf?.(caip2) ?? null;
  if (outcome === "unlisted") return "not-advertised";
  return railDropWords.get(caip2) || "config";
}
const RAIL_REASON_TEXT = {
  "probe-timeout": "not offered - our /supported read of its facilitator got no answer within our limit at boot (probe-timeout: our timeout, not the facilitator's answer)",
  "read-failed": "not offered - its facilitator answered /supported with an error, or the connection to it failed (read-failed)",
  "not-advertised": "not offered - its facilitator answered /supported without this network (not-advertised)",
  config: "not offered - its facilitator config is incomplete (see boot log for the specific guard)",
};
export function railStatus() {
  return railsConfigured.map((n) => {
    const caip2 = NETWORKS[n] || null;
    const offered = railsOffered.includes(n);
    const word = offered ? null : railReasonWord(caip2);
    const outcome = offered ? null : railRecheck?.outcomeOf?.(caip2) ?? null;
    const then = outcome === "pending"
      ? "; it is read again in the background and the rail rejoins the offer when the facilitator lists it"
      : railWatch && word !== "config" ? "; its facilitators' /supported is read again on a schedule and the rail rejoins the offer when one lists it"
      : word === "probe-timeout" || word === "read-failed" ? "; it rejoins the offer at the next restart where the facilitator lists it" : "";
    // CASHCAT beside USDG on Robinhood Chain, only while its accept is on
    // (src/cashcat-accept.js).
    return { network: n, caip2, offered, reason: offered ? null : `${RAIL_REASON_TEXT[word]}${then}`, reasonWord: word, ...(caip2 === ROBINHOOD_CAIP2 && offered && cashcatAcceptOn() ? { alsoAccepts: ["CASHCAT"] } : {}) };
  });
}
/** The Circle Gateway batched option on /api/rails: null while it is off;
 *  else the networks asked for, those offered and each one dropped with its
 *  reason word (probe-timeout, read-failed, not-advertised, not-in-offer:
 *  its plain rail is not offered, probe-skipped). */
export function gatewayBatchedRailStatus() {
  if (!gatewayBatchedStatus) return null;
  const dropped = gatewayBatchedStatus.dropped.map((d) => ({ network: d.network, reason: d.reason }));
  const offered = gatewayBatchedStatus.configured.filter((c) => !dropped.some((d) => d.network === c));
  return { status: !dropped.length ? "offered" : offered.length ? "partial" : "dropped", configured: [...gatewayBatchedStatus.configured], offered, dropped };
}

/**
 * The one-way payer id a verify failure carries (recordVerifyFailure): an HMAC
 * of the signed payer, the Solana transfer authority, or the credential, under
 * the telemetry secret. Null without a secret. Never throws.
 */
export async function verifyFailurePayerKey(ctx, { idSecret: secret } = {}) {
  // Who failed, as a one-way id. Prefer the signed EIP-3009 `from`; fall back to
  // the credential itself (SVM/Stellar payloads carry no readable payer), which
  // is what credentialKeyOf already derives for the 402 hint. Never an address.
  let payerKey = null;
  try {
    // KEYED, not a bare hash. sha256 of an EVM address is one-way only against
    // blind inversion: the input comes from a public, enumerable set - every
    // address that has settled USDC on Base - so anyone holding the analytics
    // dataset recovers the payer by hashing candidates until one matches. That is
    // pseudonymisation, not anonymisation, and the comment here claimed the
    // stronger thing. An HMAC under a secret we hold is neither forgeable nor
    // enumerable and still groups (same payer, same id) - the construction the
    // wish board already uses for caller fingerprints.
    const { createHmac } = await import("node:crypto");
    const idSecret = typeof secret === "string" ? secret : process.env.TELEMETRY_ID_SECRET || process.env.POW_SECRET || process.env.MPP_SECRET_KEY || "";
    const from = ctx?.paymentPayload?.payload?.authorization?.from;
    let basis = from ? `payer:${String(from).toLowerCase()}` : null;
    // An SVM payload carries no `authorization.from`, but its signed
    // transaction names the buyer (svm-payer.js svmPaymentAuthority): the
    // TransferChecked authority, the wallet whose tokens move. Before this the fallback below
    // keyed on the credential, and a Solana credential is a fresh transaction
    // per attempt, so one looping wallet read as a new payer every time
    // (197 ids for 197 events, 2026-09-04). Never lowercased: base58.
    if (!basis && isSvmNetwork(String(ctx?.requirements?.network || ""))) {
      const svm = svmPaymentAuthority(ctx?.paymentPayload, { feePayer: ctx?.requirements?.extra?.feePayer });
      if (svm) basis = `svm-payer:${svm}`;
    }
    if (!basis) {
      const { credentialKeyOf } = await import("./verify-hint.js");
      const cred = credentialKeyOf(ctx?.paymentPayload);
      if (cred) basis = `credential:${cred}`;
    }
    // No secret configured: emit NO id rather than a reversible one. A missing
    // dimension is a gap in telemetry; a guessable one is a claim we cannot back.
    if (basis && idSecret) payerKey = `a402:${createHmac("sha256", idSecret).update(basis).digest("hex").slice(0, 32)}`;
  } catch { /* telemetry is best-effort */ }
  return payerKey;
}

// One recorder for BOTH verify-failure shapes @x402/core produces: a
// facilitator that THROWS (non-2xx verify: CDP's shape) reaches
// onVerifyFailure; one that answers 200 `{isValid:false}` (PayAI, Solvador,
// our Stellar facilitator) takes the graceful path, which has NO failure
// hook - only onAfterVerify sees it (review 2026-08-28: 20 graceful
// rejections, zero hook firings, zero hints). Tell the buyer WHY on the 402
// (src/verify-hint.js): read their USDC balance on Base (bounded, <= 1.5 s,
// burst reads coalesced into multicall batches) and remember a readable hint under the failed
// CREDENTIAL's key, which the 402 middleware merges in for that header only.
async function recordVerifyFailure(ctx, reason, { detail = "" } = {}) {
  let bucket = "unknown";
  try {
    const { noteVerifyFailure, assetDecimalsFor, isNonDollarAsset } = await import("./verify-hint.js");
    const amount = Number(ctx?.requirements?.amount);
    const priceUsd = Number.isFinite(amount) && !isNonDollarAsset(ctx?.requirements?.network, ctx?.requirements?.asset) ? amount / 10 ** assetDecimalsFor(ctx?.requirements?.network) : null;
    const noted = await noteVerifyFailure({ paymentPayload: ctx?.paymentPayload, network: ctx?.requirements?.network, reason, priceUsd, detail, feePayer: ctx?.requirements?.extra?.feePayer, requirements: ctx?.requirements });
    if (noted) bucket = noted.bucket;
    // A Solana facilitator that refused at verify (before anything was
    // broadcast) is avoided for this request's next quote, and the answer says
    // to ask for one. A wallet that cannot cover the call is not a
    // facilitator's refusal, nor is a verify another facilitator recovered.
    if (noted && !FUNDING_RETRY.has(noted.retry) && !/\(recovered via /.test(String(reason))) await noteSvmRequote(ctx);
    // A Solana wallet with no USDC account or too little USDC: counted toward
    // the funding hold (src/svm-funding-refusal.js), never a recovered verify.
    if (noted?.svmFunding && !/\(recovered via /.test(String(reason))) {
      const { fundingKeyOf, noteFundingRefusal } = await import("./svm-funding-refusal.js");
      toolFailureMonitor().noteFundingRefusal({ network: ctx?.requirements?.network, reason: noted.svmFunding });
      await noteFundingRefusal({ key: fundingKeyOf(ctx?.paymentPayload, ctx?.requirements?.network), kind: noted.svmFunding });
    }
  } catch { /* a hint is best-effort */ }
  // Telemetry (reason, chain, route, balance BUCKET - never the payer): see posthog.js.
  const payerKey = await verifyFailurePayerKey(ctx);
  import("./posthog.js").then(({ capturePostHogVerifyFailed }) => capturePostHogVerifyFailed({
    network: ctx?.requirements?.network, scheme: ctx?.requirements?.scheme, // v2 requirements carry no resource; the buyer's payload names it (2 of
    // 7,103 verify_failed events had a path before this, 2026-10-02 audit).
    resource: ctx?.paymentPayload?.resource?.url || ctx?.requirements?.resource, errorReason: reason, payerBalanceBucket: bucket, payerKey,
  })).catch(() => {});
}

/**
 * CDP serves Base and, since its table grew, Solana and others: its label
 * names the chain a call was on ("CDP (Base)", "CDP (Solana)"), so a Solana
 * error or a Solana first-tried entry never reads as Base. An unnamed network
 * keeps the boot label.
 */
export function cdpLabelOf(network) {
  const net = typeof network === "string" ? network : "";
  const lower = net.toLowerCase();
  const rail = net ? [...RAILS, ...GATED_RAILS].find((r) => r.caip2 === net || r.name.toLowerCase() === lower || railKey(r) === lower) : null;
  return `CDP (${rail ? rail.name : net ? net.slice(0, 80) : "Base"})`;
}

// The Solana facilitator split (src/svm-facilitator-split.js), when
// SOLANA_FACILITATOR_URL is set; null otherwise.
let activeSvmSplit = null;
/** The public-index disclosure's chains in an offer (CAIP-2 ids). Solana counts
 *  while its listed facilitator is given a share of the quotes; the boot-order
 *  facilitator settles the rest. */
export function publicIndexOfferedChains(offeredIds, split = activeSvmSplit) {
  return [
    offeredIds.has(ROBINHOOD_CAIP2) && "robinhood",
    offeredIds.has(INK_CAIP2) && "ink",
    offeredIds.has(SVM_SPLIT_NETWORK) && split?.status().share > 0 && "solana",
  ].filter(Boolean);
}
/** The Solana facilitator split's health for the operator view: null when no
 *  listed facilitator is configured; else which one takes quotes now, its
 *  share, and per facilitator whether its /supported confirmed (labels and
 *  reasons only, never a signer key). */
export function svmSplitStatus() {
  try { return activeSvmSplit ? activeSvmSplit.status() : null; } catch { return null; }
}
const FUNDING_RETRY = new Set(["fund-wallet", "fund-gateway-deposit"]);
/**
 * A Solana payment its facilitator refused before broadcast, with the split
 * on: the split avoids that facilitator for the request identity's next quote
 * and the refusal answer carries `requote: true` and the sentence that says to
 * request a fresh 402. Returns the split's note, or null. Never throws.
 */
export async function noteSvmRequote(ctx, split = activeSvmSplit) {
  try {
    if (!split || ctx?.requirements?.network !== SVM_SPLIT_NETWORK) return null;
    const req = ctx?.transportContext?.request?.adapter?.req;
    if (!req) return null;
    const note = split.noteRefusal(req);
    if (!note) return null;
    const { extendHint } = await import("./verify-hint.js");
    extendHint(ctx?.paymentPayload, { requote: true, retry: "fresh-authorization", hint: SVM_REQUOTE_SENTENCE });
    console.warn(`[payments] Solana ${note.handler === "boot-order" ? facilitatorLabelFor(SVM_SPLIT_NETWORK) : note.handler} refused before broadcast on ${SVM_SPLIT_NETWORK}; the next quote for that request names ${note.other ? (note.other === "boot-order" ? facilitatorLabelFor(SVM_SPLIT_NETWORK) : note.other) : "the same facilitator (no other is usable)"}`);
    return note;
  } catch { return null; }
}

/**
 * A Solana settle refused because the transaction's recent blockhash is no
 * longer valid (the call ran past its life): the buyer's 402 names the class
 * and says to build on a fresh blockhash (src/verify-hint.js). Reads a thrown
 * failure (`ctx.error`) and a graceful failed receipt (`ctx.result`). True
 * when a hint was left. Never throws.
 */
export async function noteSvmStaleBlockhash(ctx) {
  try {
    const network = ctx?.requirements?.network;
    const said = [ctx?.error?.errorReason, ctx?.error?.errorMessage, ctx?.error?.message, ctx?.result?.errorReason, ctx?.result?.errorMessage].filter((v) => typeof v === "string").join(" ");
    const { isSvmStaleBlockhash, svmStaleBlockhashHint, rememberHint } = await import("./verify-hint.js");
    if (!ctx?.paymentPayload || !isSvmStaleBlockhash(network, said)) return false;
    return Boolean(rememberHint(ctx.paymentPayload, svmStaleBlockhashHint()));
  } catch { return false; }
}

/** The facilitator a settle or verify on `network` went to, as logs and
 *  telemetry name it: the error's own label, the Solana split's listed
 *  facilitator for a request routed there, else the network's first-tried
 *  facilitator. */
export function settleFacilitatorOf(ctx) {
  const network = ctx?.requirements?.network;
  if (ctx?.error?.__a402Facilitator) return String(ctx.error.__a402Facilitator);
  try {
    const req = ctx?.transportContext?.request?.adapter?.req;
    const listed = activeSvmSplit && network === SVM_SPLIT_NETWORK && req ? activeSvmSplit.handlerLabel(req) : null;
    if (listed) return listed;
  } catch { /* the first-tried label */ }
  return facilitatorLabelFor(network);
}
const facilitatorLabelFor = (network) => facilitatorFirstTriedByNetwork.get(network) || "primary";
/** Kept on the request for the settle_failed event. Never throws. */
function noteSettleFacilitator(ctx, via) {
  try { const req = ctx?.transportContext?.request?.adapter?.req; if (req && via) req.__a402SettleFacilitator = via; } catch { /* telemetry only */ }
}

// Networks whose first-tried facilitator is wrapped by the settle demotion.
const DEMOTION_NETWORKS = new Set();
setDemotedReader(() => demotedList());
/**
 * The facilitators' settlement-signer gas check (src/facilitator-gas.js) on a
 * schedule, one replica at a time (a lease); its readings reach every
 * replica's facilitatorFunds word through the failure monitor's shared
 * snapshots. `urls` is read at each tick. Returns the tick (tests run it).
 */
/**
 * The facilitators whose settlement gas is watched: the primary and every
 * listed fallback its /supported has confirmed. A fallback that never
 * answered is never tried for a settlement, so its unknown gas is not a
 * reason to page (its state is in the boot and recheck log lines).
 */
export function gasCheckUrls(primary, fallbacks = []) {
  return [primary, ...fallbacks.filter((f) => f?.confirmed === true).map((f) => f.url)].filter(Boolean);
}

/** ETH/USD from the crypto-price tool's own read (its CoinGecko lane and limiter). */
async function ethUsdFromCryptoPrice() {
  const { CRYPTO_TOOLS } = await import("./tools/crypto-kit.js");
  const tool = CRYPTO_TOOLS.find((t) => t.slug === "crypto-price");
  const out = await tool.handler({ coins: "ETH", currency: "usd" });
  return Number(out?.coins?.ethereum?.price);
}

// The Robinhood settle order (src/robinhood-order.js): decided here from the
// gas readings, read by the wrapped facilitator client on every settle.
let robinhoodOrder = null;
const hostOfUrl = (url) => { try { return new URL(String(url)).host; } catch { return ""; } };
/** The current Robinhood settle order (operator detail), or null. */
export function robinhoodOrderView() { return robinhoodOrder ? robinhoodOrder.view() : null; }
/**
 * The robinhoodSettler word (src/robinhood-order.js): off without an order
 * (Robinhood not offered, or no relayer key), else ok / relayer.
 */
export function robinhoodSettlerStatus({ full = false } = {}) {
  return robinhoodOrder ? robinhoodOrder.status({ full }) : { status: "off" };
}
// The container running the leased gas check updates the order as it reads
// (onReadings); every container also re-reads the merged readings (other
// containers' snapshots included) on a short timer, so the order follows the
// newest reading wherever it was taken.
function startRobinhoodOrderRefresh(order, { intervalMs = Number(process.env.ROBINHOOD_ORDER_REFRESH_MS) || 60_000 } = {}) {
  const run = async () => {
    try {
      const mon = toolFailureMonitor();
      if (typeof mon.refreshRemote === "function") await mon.refreshRemote();
      const e = mon.evaluate();
      order.update(e?.relayerGas || []);
    } catch { /* a missing reading leaves the order as it is */ }
  };
  const t = setInterval(() => { void run(); }, intervalMs);
  t.unref?.();
  return run;
}

/** True for a Stellar facilitator this deployment runs: any address but the public OpenZeppelin one. */
export function isOwnStellarFacilitator(url) {
  try { return new URL(String(url)).hostname.toLowerCase() !== "channels.openzeppelin.com"; } catch { return true; }
}

/**
 * Whether our own relayer's minimum sale price on `network`
 * (ROBINHOOD_RELAYER_MIN_PRICE_USD, INK_RELAYER_MIN_PRICE_USD)
 * is at or under the lowest price sold on `network`: the catalog's least fixed
 * list price, raised to that chain's price floor. Only then can the relayer
 * stand in for a listed facilitator on every sale, so only then is a dry
 * facilitator row covered (src/tool-failure-monitor.js). A catalog with no
 * fixed price reads covered.
 */
export function ownRelayerCoversLowestPrice(catalog, network, { relayerMinUsd = ownRelayerMinPriceUsd(network) ?? robinhoodRelayerMinPriceUsd(), env = process.env } = {}) {
  let lowest = Infinity;
  for (const def of Object.values(catalog || {})) {
    if (!def || typeof def !== "object" || typeof def.quote === "function") continue;
    const m = /^\$?\s*(\d+(?:\.\d+)?)$/.exec(String(def.price ?? "").trim());
    if (!m || !String(def.price).trim().startsWith("$")) continue;
    const usd = Number(m[1]);
    if (Number.isFinite(usd) && usd > 0 && usd < lowest) lowest = usd;
  }
  if (lowest === Infinity) return true;
  const floorMicro = networkPriceFloors(env).get(network) || 0;
  const sold = Math.max(lowest, floorMicro / 1e6);
  return Number(relayerMinUsd) <= sold + 1e-9;
}

export async function startFacilitatorGasCheck({ network, urls, ownSigners = [], schedule = true, readEthUsd = ethUsdFromCryptoPrice, onReadings = null } = {}) {
  const { leased } = await import("./state-db.js");
  const { createRelayerGasCheck, gasCheckSettings, createFloorGasCheck, evmGasLogLines } = await import("./facilitator-gas.js");
  const { evmRpcFor } = await import("./evm-rpcs.js");
  const settings = gasCheckSettings();
  // Settlement gas against the least price a settler of ours is paid for:
  // the chain's price floor, else (our relayer on, Robinhood or Ink) the
  // relayer's minimum sale price. Neither: no row.
  const gasRefUsd = () => networkFloorUsd(network) || (ownSigners.length ? ownRelayerMinPriceUsd(network) || 0 : 0);
  const floorCheck = gasRefUsd() > 0 ? createFloorGasCheck({ network, floorUsd: gasRefUsd, readEthUsd }) : null;
  const checkers = new Map(); // url-list key -> checker (keeps each signer's failure count)
  const logSeen = new Map(); // a fallback signer's last logged state (evmGasLogLines)
  const tick = leased(`facilitator-gas-${network}`, { ttlMs: 5 * 60_000, failOpen: true }, async () => {
    const list = (typeof urls === "function" ? urls() : urls || []).filter(Boolean);
    if (!list.length && !ownSigners.length) return [];
    const key = list.join(",");
    if (!checkers.has(key)) checkers.set(key, createRelayerGasCheck({ urls: list, network, rpcUrl: evmRpcFor(network), settings, ownSigners, floorCheck }));
    const readings = await checkers.get(key).check();
    // Each network's check replaces its own rows only (Robinhood and Ink run one each).
    toolFailureMonitor().noteRelayerGas(readings, { network });
    if (typeof onReadings === "function") { try { onReadings(readings); } catch { /* the order is advisory */ } }
    // The first facilitator in the settle order logs every low or unread
    // reading; a later fallback logs once per state change.
    for (const line of evmGasLogLines(readings, { network, primary: hostOfUrl(list[0]) || null, seen: logSeen })) console.warn(line);
    return readings;
  });
  if (schedule) {
    const run = () => { tick().catch(() => {}); };
    const first = setTimeout(run, 30_000);
    first.unref?.();
    const t = setInterval(run, settings.intervalMs);
    t.unref?.();
  }
  return tick;
}

/**
 * The Solana fee payers' SOL runway (src/facilitator-gas.js
 * createSvmFeePayerGasCheck) on the gas check's cadence, one replica at a time
 * (a lease). Each tick reads which facilitators a Solana quote can name now
 * and their shares (`split()` and `bootFeePayer()`, both from cached
 * /supported reads), then one getBalance per fee payer over the shared Solana
 * RPC list. Its rows replace the Solana rows of facilitatorFunds and the
 * solanaFeePayer word. Returns the tick (tests run it).
 */
export async function startSvmFeePayerGasCheck({ split = () => null, bootFeePayer = () => null, bootLabel = () => facilitatorLabelFor(SVM_SPLIT_NETWORK), rpcUrls = null, fetchImpl = undefined, schedule = true } = {}) {
  const { leased } = await import("./state-db.js");
  const { createSvmFeePayerGasCheck, svmFeePayerTargets, svmGasCheckSettings } = await import("./facilitator-gas.js");
  const urls = rpcUrls || (await import("./solana-history-rpc.js")).SOLANA_RPCS;
  const settings = svmGasCheckSettings();
  const targets = () => {
    const s = typeof split === "function" ? split() : split;
    return svmFeePayerTargets({ split: s && typeof s.feePayers === "function" ? s.feePayers() : null, bootFeePayer: bootFeePayer(), bootLabel: bootLabel() });
  };
  const checker = createSvmFeePayerGasCheck({ targets, rpcUrls: urls, network: SVM_SPLIT_NETWORK, settings, ...(fetchImpl ? { fetchImpl } : {}) });
  const tick = leased(`facilitator-gas-${SVM_SPLIT_NETWORK}`, { ttlMs: 5 * 60_000, failOpen: true }, async () => {
    const readings = await checker.check();
    toolFailureMonitor().noteRelayerGas(readings, { network: SVM_SPLIT_NETWORK });
    return readings;
  });
  if (schedule) {
    const run = () => { tick().catch(() => {}); };
    const first = setTimeout(run, 30_000);
    first.unref?.();
    const t = setInterval(run, settings.intervalMs);
    t.unref?.();
  }
  return tick;
}

/** A facilitator's host, counted by the failure monitor as "facilitator:<host>"
 *  (only calls under its URL's path, so a data API on the same host is not). */
export function registerFacilitatorUpstream(url) {
  try { toolFailureMonitor().registerUpstreamHost(url, `facilitator:${new URL(String(url)).host}`, { byPath: true }); } catch { /* not a URL */ }
}

// The catalog slug of the route a paid request is for ("POST /api/hash" ->
// "hash"), set by buildPaymentMiddleware; null for a route the catalog does
// not list.
let routeSlugOf = () => null;
/**
 * The verify-failure log line (src/verify-failure-log.js): network, scheme,
 * the route's slug, the payer's first characters (never case-folded, never
 * the whole address) and the refusal, on one bounded line. Never throws.
 */
function logVerifyFailure(verb, ctx, reason) {
  try {
    let slug = null;
    try {
      const req = ctx?.transportContext?.request?.adapter?.req;
      if (req && typeof req.method === "string" && typeof req.path === "string") slug = routeSlugOf(`${req.method} ${req.path}`);
    } catch { /* no slug */ }
    const payer = payerNamedBy(ctx, { svm: (payload) => (isSvmNetwork(ctx?.requirements?.network) ? svmPaymentAuthority(payload, { feePayer: ctx?.requirements?.extra?.feePayer }) : null) });
    console.warn(verifyFailureLine({ verb, network: ctx?.requirements?.network, scheme: ctx?.requirements?.scheme, reason, slug, payer }));
  } catch { /* a log line never decides a payment */ }
}

export function registerFacilitatorFailureHooks(server, payAiClient, solvadorClient = null, fallbackOverrides = null, { outageFor = () => null } = {}) {
  server.onVerifyFailure(async (ctx) => {
    let reason = "unknown error";
    try { reason = summarizeFacilitatorError(ctx?.error); } catch { /* an error that cannot be read is still a failure */ }
    logVerifyFailure("failed", ctx, reason);
    // A Circle Gateway batched payment is Gateway's alone: no other
    // facilitator can read a GatewayWalletBatched authorization, so it is
    // never offered to one, and its failure stands as Gateway's.
    if (isBatchedCtx(ctx)) { await recordVerifyFailure(ctx, reason); return; }
    const detail = typeof ctx?.error?.invalidMessage === "string" ? ctx.error.invalidMessage : "";
    // Before writing this off as a failed payment: was the facilitator merely
    // UNREACHABLE? @x402/core resolves one client per network and does not fall
    // back when that client throws, so a connect timeout at CDP - which is
    // first-tried for Solana - loses the sale outright while PayAI sits idle.
    // Verify is a READ, so asking another facilitator cannot double charge.
    // Only a transport failure is retried; a verdict is never second-guessed.
    // (src/verify-failover.js carries the full reasoning.)
    // Only rescue a verify when the work it unlocks is FREE for us.
    //
    // Failover is verify-only, and verify is a read, so it cannot double-charge -
    // that part holds. The cost sits one layer out: settle resolves the SAME
    // facilitator client that was just unreachable (getFacilitatorClient is a
    // deterministic lookup), and settle has no transport-error fallback BY
    // DESIGN, because retrying a possibly-broadcast settlement elsewhere is how
    // you double-settle. So a rescued verify on a metered route runs the handler,
    // spends real upstream money (up to a report tier's cap), then 402s at
    // settle: buyer not charged, gets nothing, retries, and each retry spends
    // again. Before this feature that request 402'd BEFORE the handler, free.
    //
    // Compute-payable routes make no external call at all - proven every run by
    // test-free-tier-egress.js - so rescuing those is pure upside: a sale we
    // would otherwise lose, and a failed settle costs only CPU.
    if (VERIFY_FAILOVER !== "off" && isFreeToServe(ctx?.requirements?.resource)) {
      try {
        const { verifyElsewhere } = await import("./verify-failover.js");
        const rescued = await verifyElsewhere({
          error: ctx?.error,
          paymentPayload: ctx?.paymentPayload,
          requirements: ctx?.requirements,
          registry: facilitatorRegistry,
          log: (label, msg) => console.warn(`[payments] ${msg}`),
        });
        if (rescued) {
          await recordVerifyFailure(ctx, `${reason} (recovered via ${rescued.via})`);
          return rescued;
        }
      } catch (e) {
        console.warn(`[payments] verify failover errored, original failure stands: ${String(e?.message || e).slice(0, 120)}`);
      }
    }
    await recordVerifyFailure(ctx, reason, { detail });
  });
  if (typeof server.onAfterVerify === "function") {
    server.onAfterVerify(async (ctx) => {
      if (ctx?.result && ctx.result.isValid === false) {
        const reason = typeof ctx.result.invalidReason === "string" && ctx.result.invalidReason ? ctx.result.invalidReason : "verify rejected";
        logVerifyFailure("rejected", ctx, reason);
        // The graceful shape carries the simulation's words in invalidMessage.
        await recordVerifyFailure(ctx, reason, { detail: typeof ctx.result.invalidMessage === "string" ? ctx.result.invalidMessage : "" });
      }
    });
  }

  // A GRACEFUL settle rejection — the facilitator answers { success:false }
  // without an HTTP error — never reaches onSettleFailure below: @x402/core
  // fires that hook only when the facilitator client THROWS. The graceful path
  // returns normally, the buyer gets a 402 carrying the failed receipt, and
  // without this hook the server log says NOTHING (the 2026-07-16 Robinhood
  // rejection left zero trace). afterSettle runs on graceful failures too, so
  // it closes the gap.
  server.onAfterSettle(async (ctx) => {
    const result = ctx?.result;
    if (!result || result.success !== false) return;
    const via = settleFacilitatorOf(ctx);
    noteSettleFacilitator(ctx, via);
    await noteSvmStaleBlockhash(ctx); // before the 402 is written, so it carries the hint
    console.warn(
      `[payments] facilitator settle REJECTED by ${via} on ${ctx?.requirements?.network} ` +
        `${ctx?.requirements?.scheme}: ${result.errorReason || result.errorMessage || "no reason given"}`
    );
  });

  const fallbackEnabled = /^(1|true|yes|on)$/i.test((process.env.PAYMENT_SETTLE_FALLBACK || "").trim());
  if (fallbackEnabled) {
    console.log(
      `Settle fallback: ON - chain ${solvadorClient ? "Solvador (first on its advertised networks) -> " : ""}${payAiClient ? "PayAI" : solvadorClient ? "(Solvador only)" : "(no candidates!)"}` +
        "; fires ONLY on pre-broadcast refusals (an HTTP 402, a billing refusal on our facilitator account, or on Robinhood and Ink a reverted transfer or a listed facilitator's graceful refusal with no verdict, to the next listed one), never on buyer-side or ambiguous failures"
    );
  }
  server.onSettleFailure(async (ctx) => {
    const failure = summarizeFacilitatorError(ctx?.error);
    // The facilitator that handled it, for the settle_failed event
    // (server.js) and the log line below.
    const via = settleFacilitatorOf(ctx);
    noteSettleFacilitator(ctx, via);
    // A refusal on compliance grounds (a sanctioned, blocked or flagged payer
    // or payee, a failed AML screen; or our own settler's sanctions screen) is
    // final: no fallback, no outage read, no relayer, no requote that steers
    // the next attempt to another facilitator, nothing booked
    // (src/settle-compliance.js). The 402 says so and charges nothing.
    { const o = complianceStop(ctx, ctx?.error, ctx?.error?.__a402Facilitator || via); if (o) return o; }
    // A Solana settle refused before broadcast (no transaction named): the
    // next quote for this request avoids that facilitator (the split).
    await noteSvmStaleBlockhash(ctx);
    if (isPreBroadcastSettleRejection(ctx?.error)) await noteSvmRequote(ctx);
    // A Circle Gateway batched payment never reaches the chain recovery, the
    // settle fallback, the outage read or our relayer: a GatewayWalletBatched
    // authorization is settled by Gateway alone, and handing it to a chain
    // facilitator (an HTTP 402 from Gateway reads as pre-broadcast) would be
    // a second settle path for one payment. Gateway's failure stands, and a
    // refusal about the buyer's Gateway balance is not a funds alarm on any
    // facilitator account of ours.
    if (isBatchedCtx(ctx)) {
      console.warn(`[payments] Circle Gateway batched SETTLE failed on ${ctx?.requirements?.network}: ${failure}; no other settle path is tried`);
      return;
    }
    // A facilitator QUOTA refusal is not an outage and must not read as one:
    // PayAI answers 403 free_tier_exhausted once the free monthly settlements
    // are spent (1,000 per receiving wallet). Say so in the log so the alarm
    // and the operator reach for credits, not for a status page. The same
    // receipt rule words the buyer's 402 and the breakers' 429
    // (src/payment-reject.js): an errorReason that is a verdict about the
    // payment (insufficient_funds, transaction_failed, ...) is never
    // relabelled billing by words in its message.
    // An out-of-funds or billing refusal feeds facilitatorFunds on
    // /api/gateway-status; a network whose primary is wrapped by the settle
    // demotion has already recorded its own.
    // The wrapper's note (settleAttemptOf) covers a graceful {success:false}
    // too, which @x402/core hands this hook as a new SettleError.
    const demotionAttempt = DEMOTION_NETWORKS.has(ctx?.requirements?.network) ? settleAttemptOf(ctx?.paymentPayload, ctx?.requirements?.network) : null;
    if (isFundsRefusal(`${ctx?.error?.errorReason || ""} ${failure}`) && !demotionAttempt && !(DEMOTION_NETWORKS.has(ctx?.requirements?.network) && ctx?.error?.__a402RefusalRecorded)) {
      try { toolFailureMonitor().noteFacilitatorRefusal({ network: ctx?.requirements?.network, facilitator: ctx?.error?.__a402Facilitator || facilitatorFirstTriedByNetwork.get(ctx?.requirements?.network) || "primary", reason: failure }); } catch { /* bookkeeping only */ }
    }
    if (isBillingRefusalReceipt({ success: false, errorReason: ctx?.error?.errorReason, errorMessage: failure })) {
      console.warn(
        `[payments] facilitator QUOTA exhausted on ${ctx?.requirements?.network} ` +
          `${ctx?.requirements?.scheme}: ${failure} - top up the facilitator account; this is billing, not an outage`
      );
      // The Algorand sub-cent allowance: withdraw the offer from the next
      // sub-cent 402 at once rather than serving the next buyer for free.
      // (@x402/core 2.26 routes a graceful `success:false` here too, as a
      // SettleError carrying the facilitator's errorReason.) The reason rides
      // separately so the gate applies the same verdict rule before pausing.
      noteAvmSettleRefusal({ network: ctx?.requirements?.network, payTo: ctx?.requirements?.payTo, errorReason: ctx?.error?.errorReason, reason: failure });
    }
    console.warn(
      `[payments] facilitator SETTLE failed${ctx?.error?.__a402Facilitator ? "" : ` at ${via}`} on ${ctx?.requirements?.network} ` +
        `${ctx?.requirements?.scheme}: ${failure}`
    );
    // A CASHCAT payment (src/cashcat-accept.js) was verified and settled by
    // our own relayer only, which answers after the receipt or with the
    // transaction it sent: no other settler, outage read or recovery is
    // asked, and its answer stands (a 402, not served).
    if (isCashcatRequirement(ctx?.requirements)) {
      // A failure naming a transaction (our relayer's receipt wait ran out)
      // is booked by the late-settlement hook registered after these
      // (src/late-settlements.js): its sweep reads the receipt and books the
      // payment owed at its USD price if the transfer landed and nothing was
      // served, which reads refundsOwed.
      const tx = String(ctx?.error?.transaction || "");
      if (tx) console.warn(`[cashcat] settlement not confirmed for a CASHCAT payment; transaction ${tx} is booked for the late-settlement read`);
      return;
    }
    // Ended by the settle deadlines (src/settle-deadlines.js): nothing
    // answered by the network's cap, or a fallback asked first while the
    // primary was slow failed without proving nothing was sent. The transfer
    // may still land, so no other settle is tried: the answer is an
    // unconfirmed stop, the authorization is booked for the late-settlement
    // read (owed once if it lands), and the request keeps what a resend of
    // the same payment is answered from (src/idempotency.js).
    const deadlineStop = settleDeadlineStopOf(ctx?.error);
    if (deadlineStop) {
      await markUnconfirmedStop(ctx, ctx.error, deadlineStop.via);
      noteCappedRequest(ctx?.transportContext?.request?.adapter?.req, ctx);
      return;
    }
    // "Already on-chain": the facilitator's own transfer may have landed, or
    // the payload is a replay of one that settled another call. Only chain
    // proof that the transfer is THIS request's recovers it
    // (src/settle-onchain-proof.js), and the failure never reaches the
    // fallback chain, since a second settle could charge twice.
    if (isAlreadyOnChainSettleError(ctx?.error)) {
      const r = await recoverAlreadyOnChain(ctx);
      if (!r.recovered) {
        // The chain gave no verdict for an authorization this request owns:
        // the transfer may have landed, so the authorization is booked for
        // the late-settlement reconcile (registered after these hooks), which
        // reads its state and owes a transfer that used it.
        const lateAuth = r.unread === true ? lateAuthOf(ctx) : null;
        if (lateAuth) ctx.__a402LateAuth = { ...lateAuth, via: "already on chain" };
        console.warn(`[payments] already-on-chain settle on ${ctx?.requirements?.network} not recovered: ${r.reason}${lateAuth ? "; the authorization is booked until it is read on chain" : ""}`);
        return;
      }
      settledByRecovery(ctx, r.result);
      console.warn(`[payments] recovered ${r.result.network} settlement from chain proof: tx ${r.result.transaction}`);
      return { recovered: true, result: r.result };
    }
    // "Pending" with a transaction hash: the facilitator broadcast and stopped
    // waiting for the receipt. The receipt is read for a bounded time; a
    // transfer it proves is this payment's is served like any recovered
    // settlement (claimed first). Otherwise the failure goes on exactly as
    // before: the late-settlement book reads the tx (src/pending-settle.js).
    if (!isBatchedCtx(ctx) && pendingSettleApplies(ctx)) {
      const o = await settleAfterPending(ctx);
      if (o) return o;
    }
    // The primary's own failure that does not prove nothing was sent (an
    // HTTP 5xx or 408, a dropped connection, a time limit, an answer that is
    // not a settle response) on a network with no outage read of its own: the
    // transfer may have landed, so the chain ends here exactly as a
    // fallback's ambiguous failure ends it (markUnconfirmedStop): the
    // EIP-3009 authorization goes to the late-settlement book (owed once if
    // it lands), stays claimed, and the answer is the unconfirmed one, which
    // offers no other way to pay. A clear refusal (an HTTP 402, a 4xx
    // verdict, a graceful success:false, a billing refusal, a revert) is
    // answered as before, nothing booked.
    if (primaryAmbiguousStopApplies(ctx, outageFor)) {
      await markUnconfirmedStop(ctx, ctx.error, "primary");
      return;
    }
    if (!fallbackEnabled) return;
    // Our own relayer settled first because the listed facilitator read dry
    // (src/robinhood-order.js): it is not asked again below, and its own
    // ambiguous answer is not handed back to it by the outage path.
    const ownFirst = ownFirstAttemptOf(ctx?.paymentPayload, ctx?.requirements?.network);
    // Our relayer refused before sending anything (no lock, gas over its cap,
    // its own balance too low): nothing of ours can land, so the payment goes
    // on to the listed fallbacks and then the facilitator it skipped.
    const ownRefusedFirst = ownFirst && ownRefusedOf(ctx?.paymentPayload);
    // An ambiguous failure (it may have broadcast) on a network with an outage
    // handler is read on chain rather than stopping here (src/robinhood-outage.js).
    // On Robinhood, a listed facilitator's graceful failed answer (HTTP 200
    // success:false; an HTTP error or a transport failure is not one) that
    // names no transaction and no verdict about the buyer
    // (isListedPassOnRefusal: a facilitator that answers in its own words) is
    // passed on: from then on
    // only the next LISTED facilitators are asked, never our relayer or the
    // default chain in this loop. When none of them settles it, that first
    // refusal is read on chain like any ambiguous one (settleAfterAmbiguous),
    // which finds a transfer it made after all, and only then may our relayer
    // submit. One EIP-3009 nonce moves money once, so asking another listed
    // facilitator cannot charge twice.
    const net = ctx?.requirements?.network;
    let passedOn = null;
    if (!ownRefusedFirst && !isRetryableSettleRefusal(ctx?.error, net)) {
      if (ownFirst || !gracefulRefusalOf(ctx?.paymentPayload) || !isListedPassOnRefusal(ctx?.error, net)) return ownFirst ? undefined : settleAfterAmbiguous(ctx, ctx?.error, "primary", outageFor);
      passedOn = { err: ctx.error, via: "primary" };
    }
    const readPassedOn = async () => (passedOn && !ctx.__a402AmbiguousRead ? settleAfterAmbiguous(ctx, passedOn.err, passedOn.via, outageFor) : undefined);
    // A refusal that is retryable only because the transfer reverted reaches
    // only the facilitators the operator listed for it (revertRetry), never
    // the default chain: with no listed fallback the chain stops exactly as it
    // always did. The mode follows the latest refusal along the chain.
    let revertOnly = !ownRefusedFirst && !passedOn && !isPreBroadcastSettleRejection(ctx?.error);
    // A facilitator the demotion wrapper already asked for this payment is
    // not asked again. After our relayer's nothing-sent refusal the
    // facilitator takes its place in the chain.
    const facilitatorRetry = ownRefusedFirst ? facilitatorRetryOf(ctx?.paymentPayload) : null;
    const candidates = fallbackCandidatesFor(ctx?.requirements?.network, payAiClient, solvadorClient, fallbackOverrides)
      .flatMap((c) => (ownFirst && c.own ? (facilitatorRetry ? [{ name: facilitatorRetry.name, client: { settle: facilitatorRetry.settle }, revertRetry: true }] : []) : [c]))
      .filter(({ name }) => !(demotionAttempt || settleAttemptOf(ctx?.paymentPayload, ctx?.requirements?.network))?.asked.has(name));
    for (const { name, client, revertRetry, own } of candidates) {
      if (passedOn && (revertRetry !== true || own)) continue;
      if (revertOnly && revertRetry !== true) continue;
      try {
        const result = await client.settle(ctx.paymentPayload, ctx.requirements);
        // A graceful 200 {success:false} from a fallback is judged by the same
        // gate: a billing refusal on our account there (it signed nothing)
        // lets the chain continue; any other failed result ends the chain and
        // the primary's refusal stands (never "recovered" with a failure).
        if (result?.success !== true) {
          { const o = complianceStop(ctx, result, name); if (o) return o; }
          if (isFundsRefusal(result)) { try { toolFailureMonitor().noteFacilitatorRefusal({ network: ctx?.requirements?.network, facilitator: name, reason: String(result?.errorReason || result?.errorMessage || "") }); } catch { /* bookkeeping only */ } }
          console.warn(
            `[payments] ${name} settle fallback REJECTED on ${ctx?.requirements?.network}: ` +
              `${result?.errorReason || result?.errorMessage || "no reason given"}`
          );
          const refusal = Object.assign(new Error(String(result?.errorMessage || result?.errorReason || "settle rejected")), {
            errorReason: result?.errorReason, errorMessage: result?.errorMessage, transaction: result?.transaction,
          });
          GRACEFUL_REFUSALS.add(refusal);
          if (isRetryableSettleRefusal(refusal, net)) { if (!passedOn) revertOnly = !isPreBroadcastSettleRejection(refusal); continue; }
          if (!own && revertRetry === true && isListedPassOnRefusal(refusal, net)) { passedOn ||= { err: refusal, via: name }; continue; }
          // The chain stops here. A refusal that names a transaction may still
          // land: the late-settlement book reads it (src/late-settlements.js).
          // A pending answer with a transaction is read on chain first, within
          // the same bounds as the primary's; an ambiguous one from a listed
          // facilitator goes to the network's outage read, and so does an
          // earlier refusal that was passed on.
          { const o = await settleAfterFallbackPending(ctx, refusal, name); if (o) return o; }
          if (!own) { const o = await settleAfterAmbiguous(ctx, refusal, name, outageFor); if (o) return o; }
          { const o = await readPassedOn(); if (o) return o; }
          // Our own relayer's refusal before it signed anything (nothingSent)
          // proves nothing of ours can land, and a graceful verdict about the
          // buyer's payment that names no transaction is a decided answer:
          // the earlier refusal stands, nothing booked. Anything else is how
          // the chain ended (markUnconfirmedStop).
          if ((own && result?.nothingSent === true && !String(result?.transaction || "")) || isDecidedSettleVerdict(result)) return;
          await markUnconfirmedStop(ctx, refusal, name);
          return;
        }
        // A recovered settlement fires no afterSettle hook (the vendor returns
        // it as-is): its transaction is claimed here, and one another request
        // served or the late-settlement book booked owed is never served
        // again (a settler that answers a cached result for a resent
        // authorization cannot turn one transfer into two answers).
        const heldBy = await recoveredTxHeldElsewhere(ctx, result);
        if (heldBy) {
          console.warn(`[payments] ${name} settle fallback on ${ctx?.requirements?.network} answered tx ${result?.transaction}, already ${heldBy === OWED_ELSEWHERE ? "booked owed" : "held by another request"}; not served`);
          return owedRecovery(ctx, result, heldBy);
        }
        // The in-flight cover's release is called here for the same reason.
        settledByRecovery(ctx, result);
        console.warn(
          `[payments] recovered ${ctx?.requirements?.network} settlement via ${name} fallback ` +
            `(PAYMENT_SETTLE_FALLBACK=true; ${ownRefusedFirst ? "own relayer refused, nothing sent" : passedOn ? `${passedOn.via} refused with no verdict and no transaction` : isPreBroadcastSettleRejection(ctx?.error) ? "primary rejected pre-broadcast" : "primary's transfer reverted, nothing moved"})`
        );
        return { recovered: true, result };
      } catch (err) {
        { const o = complianceStop(ctx, err, name); if (o) return o; }
        if (isFundsRefusal(`${err?.errorReason || ""} ${summarizeFacilitatorError(err)}`)) { try { toolFailureMonitor().noteFacilitatorRefusal({ network: ctx?.requirements?.network, facilitator: name, reason: summarizeFacilitatorError(err) }); } catch { /* bookkeeping only */ } }
        console.warn(
          `[payments] ${name} settle fallback ALSO failed on ${ctx?.requirements?.network}: ` +
            summarizeFacilitatorError(err)
        );
        // The double-settle gate applies BETWEEN fallbacks exactly as it does
        // after the primary: only a clean pre-broadcast rejection (an HTTP
        // 402, or a billing refusal on our account) proves this facilitator
        // did not broadcast, so only that lets the chain continue to the next
        // candidate. A timeout/5xx here may
        // mean the transfer is already on-chain — trying anyone else could
        // charge the buyer twice, so the chain STOPS.
        if (!isRetryableSettleRefusal(err, net)) {
          { const o = await settleAfterFallbackPending(ctx, err, name); if (o) return o; }
          if (!own) { const o = await settleAfterAmbiguous(ctx, err, name, outageFor); if (o) return o; }
          { const o = await readPassedOn(); if (o) return o; }
          // An HTTP 4xx (not a time limit or a rate limit) whose body is a
          // decided verdict on the buyer's payment and names no transaction
          // reads like the same verdict answered gracefully: the earlier
          // refusal stands, nothing booked. Any other HTTP error is how the
          // chain ended.
          if (isDecidedHttpSettleVerdict(err)) return;
          await markUnconfirmedStop(ctx, err, name);
          return;
        }
        if (!passedOn) revertOnly = !isPreBroadcastSettleRejection(err);
      }
    }
    // Every listed facilitator after a passed-on refusal refused too (or none
    // was left): that refusal is read on chain now. A FALLBACK's passed-on
    // refusal the read did not settle is how the chain ended.
    { const o = await readPassedOn(); if (o) return o; }
    if (passedOn && passedOn.err !== ctx?.error) await markUnconfirmedStop(ctx, passedOn.err, passedOn.via);
    return undefined;
  });
}

/**
 * The end of a settle whose refusal is on compliance grounds
 * (isComplianceSettleRefusal): counted (our own settler counts its own
 * screen), and answered a failed result that names no transaction, so the
 * buyer's 402 says the settlement provider's compliance check refused it and
 * nothing was charged. Undefined for any other refusal.
 */
function complianceStop(ctx, refusal, via) {
  if (!isComplianceSettleRefusal(refusal)) return undefined;
  const own = isOwnScreenRefusal(refusal);
  const network = ctx?.requirements?.network;
  if (!own) noteComplianceRefusal({ network, via });
  // The signed payer: a Permit2 payment is signed by its Permit2 signer, and
  // an `authorization` block beside it is covered by no signature.
  const inner = ctx?.paymentPayload?.payload;
  const signedFrom = inner?.permit2Authorization ? inner.permit2Authorization.from : inner?.authorization?.from;
  const payer = typeof refusal?.payer === "string" ? refusal.payer : signedFrom;
  // Kept in full for the records rule and the rejected-transaction report
  // (src/sanctions-events.js); never awaited.
  try {
    recordSanctionsEvent({ kind: own ? "own-screen-refusal" : "provider-refusal", address: typeof payer === "string" ? payer : null, rail: "x402", network: network ?? null, amount: ctx?.requirements?.amount ?? null, asset: ctx?.requirements?.asset ?? null, route: typeof ctx?.requirements?.resource === "string" ? ctx.requirements.resource : null, via: typeof via === "string" ? via : null }).catch(() => {});
  } catch { /* recording never changes the settle's end */ }
  return { recovered: true, result: complianceRefusedResult({ network, payer, own }) };
}

/**
 * A recovered settlement whose transaction the late-settlement book already
 * booked owed (recoveredTxHeldElsewhere answered OWED_ELSEWHERE): the
 * earlier refusal no longer describes the payment (its transfer landed), so
 * the settle ends on a failed result naming the transfer, with the reason
 * settled_refund_owed (src/payment-reject.js settledRefundOwedRefusal words
 * the 402). Ending it here also keeps the authorization claimed and books
 * nothing more: the debt is the late book's, once. Any other holder (a
 * request that served the transfer) keeps the earlier refusal (undefined).
 */
function owedRecovery(ctx, result, heldBy) {
  if (heldBy !== OWED_ELSEWHERE) return undefined;
  return { recovered: true, result: settledRefundOwedResult(ctx, result) };
}

/**
 * A fallback's graceful failed answer (HTTP 200, success:false) that decides
 * the payment: it names no transaction and its reason is a verdict about the
 * buyer's payment (src/settle-verdict.js isPaymentVerdictReason: a signature,
 * the balance, an expired or not-yet-valid window, a payload or scheme the
 * facilitator does not take, as a code or in words). Never a used or canceled
 * authorization (a transfer may have used it), and never an HTTP error or a
 * transport failure (those reach the catch branch, not this one).
 */
export function isDecidedSettleVerdict(result) {
  if (!result || typeof result !== "object" || result.success === true) return false;
  if (String(result.transaction || "").trim()) return false;
  const reason = String(result.errorReason || "").trim();
  if (!reason || isUsedAuthorizationReason(reason)) return false;
  return isPaymentVerdictReason(reason);
}

/**
 * A fallback's HTTP 4xx settle refusal that decides the payment: a parsed
 * settle body (@x402/core SettleError: statusCode, errorReason, transaction)
 * whose reason is a decided verdict on the buyer's payment
 * (isDecidedSettleVerdict) and that names no transaction. Never a 408 or a
 * 429 (the facilitator did not decide anything), never a 5xx, and never an
 * error with no parsed body (an unreadable or transport failure).
 */
export function isDecidedHttpSettleVerdict(err) {
  if (!err || typeof err !== "object") return false;
  const status = Number(err.statusCode ?? err.status);
  if (!Number.isInteger(status) || status < 400 || status > 499 || status === 408 || status === 429) return false;
  if (typeof err.errorReason !== "string" || !err.errorReason.trim()) return false;
  return isDecidedSettleVerdict({ success: false, errorReason: err.errorReason, transaction: err.transaction });
}

/**
 * A settle failure from the facilitator first asked that does not prove
 * nothing was sent: an answer that could not be read, a transport failure (a
 * dropped connection, an abort, a time limit), or an HTTP 5xx or 408 with no
 * graceful success:false behind it. Never a failure naming a transaction (the
 * late-settlement hook reads that one), a graceful refusal, a refusal made
 * before sending (an HTTP 402, a billing refusal), a revert another settler
 * may retry, or a 4xx whose body is a decided verdict on the buyer's payment.
 */
export function isPrimaryAmbiguousSettleFailure(err, { network = "", graceful = false } = {}) {
  if (!err || typeof err !== "object" || graceful) return false;
  if (typeof err.transaction === "string" && err.transaction.trim()) return false;
  if (isUnreadableSettleAnswer(err)) return true;
  if (isPreBroadcastSettleRejection(err) || isRetryableSettleRefusal(err, network) || isRevertedAuthorizationTransfer(err)) return false;
  if (isComplianceSettleRefusal(err) || isDecidedHttpSettleVerdict(err)) return false;
  // A settle answer in the protocol's own shape that is a decided verdict on
  // the buyer's payment (insufficient funds, a bad signature, an expired
  // window), whatever status carried it: @x402/core turns a graceful HTTP 200
  // success:false into a SettleError with a synthetic 500, so the status
  // alone cannot tell it from a server error.
  if (typeof err.errorReason === "string" && isDecidedSettleVerdict({ success: false, errorReason: err.errorReason, transaction: err.transaction })) return false;
  // Any other answer in that shape (a SettleError: the facilitator's own
  // success:false with a reason, at any status) is the facilitator stating
  // that it did not settle, and it keeps the path it always had (a used
  // authorization is read on chain there): only a reason that is itself a
  // time limit leaves the outcome open. The ambiguous answers are the ones
  // with no such statement: a body that is not a settle answer, an HTML
  // error page, a dropped connection.
  if (err.name === "SettleError" && typeof err.errorReason === "string" && err.errorReason.trim() && !err.cause && !/time[ _-]?d?[ _-]?out/i.test(err.errorReason)) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError" || err.code || err.cause) return true;
  const m = /settle failed \((\d{3})\)/i.exec(String(err.message || ""));
  const status = Number(err.statusCode ?? err.status ?? (m ? m[1] : NaN));
  if (Number.isInteger(status)) return status >= 500 || status === 408;
  // fetch's own failure carries a cause; an error with neither a status nor
  // a cause is not one this rule can read.
  return false;
}

/** Whether the primary's failure ends the chain unconfirmed: an EIP-3009
 *  exact payment on a settle-deadline network with an RPC the late book
 *  reads (deadlineEligible), no outage read of its own (Robinhood keeps its
 *  chain read and relayer), not a batched payment, and an ambiguous failure. */
function primaryAmbiguousStopApplies(ctx, outageFor) {
  const network = String(ctx?.requirements?.network || "");
  if (!Object.values(SETTLE_DEADLINE_NETWORKS).includes(network) || isBatchedCtx(ctx)) return false;
  try { if (outageFor(network)) return false; } catch { return false; }
  if (!deadlineEligible(ctx?.paymentPayload, ctx?.requirements)) return false;
  return isPrimaryAmbiguousSettleFailure(ctx?.error, { network, graceful: gracefulRefusalOf(ctx?.paymentPayload) });
}

/** A facilitator answer @x402/core could not read as a settle response (its
 *  FacilitatorResponseError: an HTTP 200 with invalid JSON or invalid data).
 *  The facilitator may have settled before it answered. */
export function isUnreadableSettleAnswer(err) {
  return !!err && typeof err === "object" && (err.name === "FacilitatorResponseError" || err.constructor?.name === "FacilitatorResponseError");
}

// This server's public origin, for the refund lookup an unconfirmed answer
// names (set by buildPaymentMiddleware).
let publicOrigin = null;

/**
 * The settle chain was opened by a refusal made before sending (the
 * primary's billing refusal, an HTTP 402, a reverted transfer, a listed
 * facilitator's graceful refusal with no verdict) and a FALLBACK then ended
 * it on an answer that does not prove nothing was sent: an HTTP error other
 * than a 402, a time limit, a dropped connection, an unreadable answer, a
 * failure naming a transaction, a graceful failed answer that is not a
 * verdict about the buyer's payment, or a listed fallback's passed-on
 * refusal no chain read settled. The earlier refusal no longer describes
 * the payment, so:
 *  - a named transaction is noted for the late-settlement book (noteLateTx);
 *    with none named, an EIP-3009 authorization itself is
 *    (`ctx.__a402LateAuth`, src/late-settlements.js), so a transfer that
 *    lands is found and owed once, and the authorization stays claimed
 *    meanwhile (src/settlement-claims.js namesUnsettledTx). A Permit2 or
 *    non-EVM payment with no transaction has nothing the book reads, and the
 *    answer then promises no record;
 *  - the answer is restated (explainUnconfirmedStop): no "nothing was
 *    charged", no other way to pay, the transaction to watch when named, the
 *    time the signed authorization stops being usable, and a receipt reading
 *    settlement_unconfirmed, which the settle breaker counts as not the
 *    buyer's (src/settle-fault.js).
 */
async function markUnconfirmedStop(ctx, err, via) {
  if (!ctx || typeof ctx !== "object" || isBatchedCtx(ctx)) return;
  try { ctx.__a402UnconfirmedExpiry = await paymentExpiryOf(ctx); } catch { ctx.__a402UnconfirmedExpiry = null; }
  noteLateTx(ctx, err?.transaction, via);
  const named = ctx.__a402LateTx?.transaction || null;
  if (!named && !ctx.__a402LateAuth?.nonce) {
    const la = lateAuthOf(ctx);
    if (la) ctx.__a402LateAuth = { ...la, via };
  }
  ctx.__a402UnconfirmedStop = { via, transaction: named };
  const network = ctx?.requirements?.network;
  console.warn(`[payments] ${network} settle chain ended unconfirmed at ${via}${named ? ` (tx ${named})` : ""}: ${ctx.__a402LateAuth?.nonce ? "the authorization goes to the late-settlement book" : named ? "the transaction goes to the late-settlement book" : "nothing the late-settlement book reads"}; the answer names no other way to pay`);
  explainUnconfirmedStop(ctx, network, named ? [named] : []);
}

const validBeforeOfPayload = (payload) => payload?.payload?.authorization?.validBefore ?? payload?.payload?.permit2Authorization?.deadline ?? null;

// A Solana transaction lands only while its recent blockhash is valid: about
// 60 to 90 seconds after that blockhash, which is older than the request.
// Counted from the moment the chain stopped, with room for slow slots, it is
// a time after which the signed transaction can no longer land.
const SVM_BLOCKHASH_BOUND_SECONDS = 120;

/**
 * The point after which this payment can no longer move money, for the
 * unconfirmed answer (src/payment-reject.js unconfirmedSettleRefusal):
 * `validBefore` (an EIP-3009 authorization's validBefore or a Permit2
 * deadline; on Solana the blockhash bound above), `lastValidRound` (an
 * Algorand transaction's lastValid round) or `expirationLedger` (the latest
 * ledger a Stellar payer's signed authorization entries expire at). Null when
 * the payment carries none the server can read: the answer then makes no
 * time promise.
 */
export async function paymentExpiryOf(ctx) {
  const payload = ctx?.paymentPayload;
  const network = typeof ctx?.requirements?.network === "string" ? ctx.requirements.network : "";
  if (network.startsWith("eip155:")) { const vb = validBeforeOfPayload(payload); return vb != null ? { validBefore: vb } : null; }
  if (network.startsWith("solana:")) return payload?.payload?.transaction ? { validBefore: Math.floor(Date.now() / 1000) + SVM_BLOCKHASH_BOUND_SECONDS } : null;
  if (network.startsWith("algorand:")) {
    const { lastValidFromPayload } = await import("./avm-validity.js");
    const lv = lastValidFromPayload(payload);
    return lv != null ? { lastValidRound: String(lv) } : null;
  }
  if (network.startsWith("stellar:")) {
    const ledger = await stellarAuthExpiryLedgerOf(payload);
    return ledger ? { expirationLedger: String(ledger) } : null;
  }
  return null;
}

/** The latest signatureExpirationLedger among the address-credential
 *  authorization entries of a Stellar payment's signed envelope, or null. */
async function stellarAuthExpiryLedgerOf(payload) {
  try {
    const xdr = payload?.payload?.transaction;
    if (typeof xdr !== "string" || !xdr || xdr.length > 40_000) return null;
    const sdk = await import("@stellar/stellar-sdk");
    // This server's one reader of an encoded transaction (base64BytesOf), as
    // the replay key reads it, so every spelling of one envelope reads one
    // expiry (stellar-sdk 17's own reader refuses a character outside the alphabet).
    const bytes = base64BytesOf(xdr);
    if (!bytes) return null;
    const env = sdk.xdr.TransactionEnvelope.fromXdr(bytes);
    const kind = env.type;
    const inner = kind === "envelopeTypeTxFeeBump" ? env.feeBump.tx.innerTx : null;
    const tx = kind === "envelopeTypeTx" ? env.v1.tx : inner?.type === "envelopeTypeTx" ? inner.v1.tx : null;
    let max = 0;
    for (const op of tx ? tx.operations : []) {
      if (op.body.type !== "invokeHostFunction") continue;
      for (const entry of op.body.invokeHostFunctionOp.auth) {
        const a = stellarAddressCredentialsOf(entry);
        if (!a) continue;
        const n = Number(a.signatureExpirationLedger);
        if (Number.isSafeInteger(n) && n > max) max = n;
      }
    }
    return max > 0 ? max : null;
  } catch { return null; }
}

/**
 * Restate this request's settle-failure 402 for a chain that ended
 * unconfirmed (src/payment-reject.js unconfirmedSettleRefusal). The send is
 * wrapped, like explainPendingRefusal's and after the verify hint shaped the
 * body, so a JSON 402 body gets the reason, the retry verb, the network, any
 * named transaction, the authorization's validBefore and the hint, and the
 * PAYMENT-RESPONSE receipt (the primary's refusal as the library wrote it) is
 * replaced by one whose errorReason is settlement_unconfirmed. The refusal is
 * built at send time: the late-settlement hook has said by then whether
 * anything was recorded (`ctx.__a402LateBooked`), and only then does the hint
 * promise a repayment record. The facilitator's own words the receipt guard
 * kept for the settle breaker (RAW_SETTLE_RECEIPT) are put back after the
 * restated receipt passes the guard. A pending explanation already set for
 * the request keeps its body (it names every noted transaction); the receipt
 * is restated either way. The answer as sent is left on the request
 * (`__a402UnconfirmedAnswer`) for the replay of the same payment
 * (src/idempotency.js).
 */
function explainUnconfirmedStop(ctx, network, txs) {
  const req = ctx?.transportContext?.request?.adapter?.req;
  const res = req?.res;
  if (!res || typeof res.send !== "function") return;
  req.__a402UnconfirmedStop = { ctx, transactions: txs, transaction: txs[0] || null, network };
  if (res.__a402UnconfirmedStopWrapped) return;
  res.__a402UnconfirmedStopWrapped = true;
  const origSend = res.send;
  res.send = function unconfirmedStopSend(chunk) {
    try {
      const u = req.__a402UnconfirmedStop;
      if (u && res.statusCode === 402 && !res.headersSent) {
        const pending = req.__a402PendingRefusal || null;
        const kept = req[RAW_SETTLE_RECEIPT];
        let receiptHeader = null;
        for (const name of ["PAYMENT-RESPONSE", "X-PAYMENT-RESPONSE"]) {
          const h = res.getHeader(name);
          if (typeof h !== "string" || !h) continue;
          let receipt = null;
          try { receipt = JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch { receipt = null; }
          const restated = unconfirmedSettleReceipt(receipt, { transaction: u.transaction || pending?.transactions?.[0] || null, network: u.network });
          if (restated) { receiptHeader = Buffer.from(JSON.stringify(restated)).toString("base64"); res.setHeader(name, receiptHeader); }
        }
        if (kept) { try { Object.defineProperty(req, RAW_SETTLE_RECEIPT, { value: kept, configurable: true, writable: true, enumerable: false }); } catch { /* bookkeeping only */ } }
        if (typeof chunk === "string" && chunk.trimStart().startsWith("{")) {
          let body = JSON.parse(chunk);
          if (body && typeof body === "object" && !Array.isArray(body)) {
            if (!pending) {
              const exp = u.ctx?.__a402UnconfirmedExpiry || {};
              const refusal = unconfirmedSettleRefusal({ network: u.network, transactions: u.transactions, booked: u.ctx?.__a402LateBooked === true, validBefore: exp.validBefore ?? null, lastValidRound: exp.lastValidRound ?? null, expirationLedger: exp.expirationLedger ?? null, origin: publicOrigin });
              body = withPendingSettleRefusal(body, refusal);
              chunk = JSON.stringify(body);
              req.__paymentRejectReason = refusal.reason;
            }
            // The pending explanation (its wrapper runs after this one) shapes
            // the body the same way for the copy kept for a replay.
            req.__a402UnconfirmedAnswer = { body: pending ? withPendingSettleRefusal(body, pending) : body, receipt: receiptHeader, validBefore: validBeforeOfPayload(u.ctx?.paymentPayload) };
          }
        }
      }
    } catch { /* an explanation must never break the answer */ }
    return origSend.call(this, chunk);
  };
}

/**
 * After a pending settle answer that names a transaction: every noted
 * transaction's receipt is read (src/pending-settle.js), and a transfer proven
 * to be this payment's is claimed and served. The facilitator's pending 5xx
 * answers for this payment are then counted as ok upstream outcomes, in the
 * lane each was counted in. Each outcome is counted per network and
 * facilitator on the failure monitor. Answers the hook result, or undefined
 * when the failure stands (the late-settlement book then books every noted
 * transaction).
 */
async function settleAfterPending(ctx, { error = null, via = null } = {}) {
  const network = ctx?.requirements?.network;
  // A fallback's pending answer is read through the same path as the
  // primary's: its refusal stands in for the failure the hook was given (so
  // its transaction is read beside every noted one), and its outcome is
  // counted under the fallback's label.
  const readCtx = error ? { ...ctx, error } : ctx;
  const notes = peekPendingAnswers(ctx?.paymentPayload);
  const facilitator = via || pendingFacilitatorOf(notes, ctx, network);
  const count = (outcome) => { try { toolFailureMonitor().notePendingSettle({ network, facilitator, outcome }); } catch { /* bookkeeping only */ } };
  let r;
  try { r = await confirmPendingSettle(readCtx); } catch (e) { r = { recovered: false, code: "rpcError", reason: `receipt read errored: ${String(e?.message || e).slice(0, 120)}` }; }
  if (!r.recovered) {
    if (r.code !== "notApplicable") count(r.code);
    console.warn(`[payments] ${network} pending settle${via ? ` (${via} fallback)` : ""} not recovered: ${r.reason}; each noted transaction is booked until it is read on chain`);
    // The buyer's 402 says the transfer may still land and is then owed,
    // and names each noted transaction. Not when the transfer is already a
    // sale (it answered another request) or nothing was read at all.
    if (!PENDING_REFUSAL_SILENT.has(r.code)) explainPendingRefusal(ctx, network, pendingTxsOf(readCtx));
    return undefined;
  }
  const heldBy = await recoveredTxHeldElsewhere(ctx, r.result);
  if (heldBy) {
    count("heldElsewhere");
    console.warn(`[payments] ${network} pending settle: tx ${r.result.transaction} already ${heldBy === OWED_ELSEWHERE ? "booked owed" : "held by another request"}; not served`);
    return owedRecovery(ctx, r.result, heldBy);
  }
  count("recovered");
  forgivePendingAnswers(takePendingAnswers(ctx?.paymentPayload), { network, facilitator, outcome: null });
  settledByRecovery(ctx, r.result);
  console.warn(`[payments] recovered ${network} settlement after a pending answer: tx ${r.result.transaction} (read on chain)`);
  return { recovered: true, result: r.result };
}

/** A fallback's refusal that is a pending answer naming a transaction, read
 *  on chain like the primary's (src/pending-settle.js); undefined when it is
 *  not one, or when its transfer is not proven (the chain then stops as it
 *  always did, and the late-settlement book books the transaction). */
async function settleAfterFallbackPending(ctx, refusal, via) {
  if (isBatchedCtx(ctx) || !pendingSettleTxOf(refusal)) return undefined;
  if (!pendingSettleApplies({ ...ctx, error: refusal })) return undefined;
  return settleAfterPending(ctx, { error: refusal, via });
}

// Unrecovered outcomes whose 402 carries no pending explanation: nothing was
// read, or the transfer is already a sale or held by another request.
const PENDING_REFUSAL_SILENT = new Set(["notApplicable", "alreadySold", "heldElsewhere"]);

/**
 * Mark this request's settle-failure 402 with the unconfirmed-settlement
 * explanation (src/payment-reject.js pendingSettleRefusal): the response's
 * send is wrapped so a JSON 402 body gets the reason, hint, network and the
 * noted transactions. It runs last, after the verify hint and the PoW hint
 * shaped the body, so a primary's quota explanation ("nothing was charged")
 * never stands beside a transfer that may still land. The PAYMENT-RESPONSE
 * header is not touched, and any other status goes out unchanged. The answer
 * as sent is left on the request (`__a402UnconfirmedAnswer`) for the replay
 * of the same payment (src/idempotency.js).
 */
function explainPendingRefusal(ctx, network, txs) {
  const req = ctx?.transportContext?.request?.adapter?.req;
  const res = req?.res;
  if (!res || typeof res.send !== "function") return;
  const refusal = pendingSettleRefusal({ network, transactions: txs });
  if (!refusal) return;
  req.__a402PendingRefusal = refusal;
  if (res.__a402PendingRefusalWrapped) return;
  res.__a402PendingRefusalWrapped = true;
  const origSend = res.send;
  res.send = function pendingExplainedSend(chunk) {
    try {
      const r = req.__a402PendingRefusal;
      if (r && res.statusCode === 402 && !res.headersSent && typeof chunk === "string" && chunk.trimStart().startsWith("{")) {
        const body = JSON.parse(chunk);
        if (body && typeof body === "object" && !Array.isArray(body)) {
          const explained = withPendingSettleRefusal(body, r);
          chunk = JSON.stringify(explained);
          req.__paymentRejectReason = r.reason;
          // The answer as sent is kept for the same payment sent again, as an
          // unconfirmed stop's is (src/idempotency.js): its authorization
          // stays claimed while the transfer may land, so a re-send that ran
          // would only meet that claim. An unconfirmed stop's wrapper, when
          // it ran first, already kept the answer with its restated receipt.
          if (!req.__a402UnconfirmedAnswer) {
            const h = res.getHeader("PAYMENT-RESPONSE") ?? res.getHeader("X-PAYMENT-RESPONSE");
            req.__a402UnconfirmedAnswer = { body: explained, receipt: typeof h === "string" && h ? h : null, validBefore: validBeforeOfPayload(ctx?.paymentPayload) };
          }
        }
      }
    } catch { /* an explanation must never break a 402 */ }
    return origSend.call(this, chunk);
  };
}

/** The facilitator a payment's pending answers came from, as the failure
 *  monitor names it. */
function pendingFacilitatorOf(notes, ctx, network) {
  const host = notes.find((n) => n?.host)?.host;
  let name = null;
  try { name = host ? toolFailureMonitor().upstreamNameOf(host) || host : null; } catch { name = host || null; }
  return name || ctx?.error?.__a402Facilitator || facilitatorFirstTriedByNetwork.get(network) || "primary";
}

/**
 * A payment whose pending answers proved good (recovered on chain, or settled
 * by the library's own retry): each pending 5xx answer is moved back to ok in
 * the upstream count, in the lane it was counted in, and counted as
 * forgivenPending. `outcome` (when set) is counted once as well.
 */
function forgivePendingAnswers(notes, { network = null, facilitator = null, outcome = null } = {}) {
  const list = Array.isArray(notes) ? notes : [];
  const net = network || "unknown";
  const fac = facilitator || pendingFacilitatorOf(list, null, net);
  try {
    const m = toolFailureMonitor();
    if (outcome) m.notePendingSettle({ network: net, facilitator: fac, outcome });
    for (const a of list) {
      if (!a?.s5xx) continue;
      if (m.forgiveUpstream(a.host, "s5xx", { at: a.at, origin: a.lane })) m.notePendingSettle({ network: net, facilitator: fac, outcome: "forgivenPending" });
    }
  } catch { /* bookkeeping only */ }
}

/** Count one pending-settle outcome for these notes, forgiving nothing. */
function countPendingOutcome(notes, { network = null, facilitator = null, outcome } = {}) {
  const list = Array.isArray(notes) ? notes : [];
  const net = network || "unknown";
  try { toolFailureMonitor().notePendingSettle({ network: net, facilitator: facilitator || pendingFacilitatorOf(list, null, net), outcome }); } catch { /* bookkeeping only */ }
}

/** True for a hook context whose payment or requirement is the Circle
 *  Gateway batched kind (src/gateway-wire.js). */
function isBatchedCtx(ctx) {
  return isGatewayBatchedPayment(ctx?.paymentPayload) || isGatewayBatchedPayment(ctx?.requirements);
}

/**
 * After an AMBIGUOUS settle failure (it may have broadcast; see
 * src/robinhood-outage.js), the network's outage handler reads the buyer's
 * authorization on chain. A transfer it proves is ours is served like any
 * recovered settlement (claimed first, so one transfer answers one request);
 * otherwise the payment is refused and, when the authorization can still be
 * used, booked for the late-settlement book on `ctx.__a402LateAuth`. Answers
 * the hook result, or undefined when nothing applies (the chain stops as it
 * always did).
 */
// A listed fallback's graceful HTTP 200 refusal (built in the settle chain).
const GRACEFUL_REFUSALS = new WeakSet();
async function settleAfterAmbiguous(ctx, err, via, outageFor) {
  const network = ctx?.requirements?.network;
  const outage = outageFor(network);
  if (!outage) return undefined;
  const { isAmbiguousSettleFailure } = await import("./robinhood-outage.js");
  // A graceful HTTP 200 refusal's words count as a verdict there; an HTTP
  // error's never do (it may have broadcast).
  const graceful = GRACEFUL_REFUSALS.has(err) || (err === ctx?.error && gracefulRefusalOf(ctx?.paymentPayload));
  if (!isAmbiguousSettleFailure(err, { isPreBroadcast: isPreBroadcastSettleRejection, isRevertRetry: (e) => isRetryableSettleRefusal(e, network), graceful })) return undefined;
  // One chain read per payment: a passed-on refusal is not read again after it.
  if (ctx && typeof ctx === "object") ctx.__a402AmbiguousRead = true;
  let r;
  try { r = await outage.handle(ctx); } catch (e) {
    console.warn(`[payments] ${network} outage check after ${via} errored: ${String(e?.message || e).slice(0, 120)}`);
    r = { refused: true, lateAuth: lateAuthOf(ctx), reason: "outage check errored" };
  }
  if (!r) return undefined;
  if (r.served) {
    const heldBy = await recoveredTxHeldElsewhere(ctx, r.result);
    if (heldBy) {
      console.warn(`[payments] ${network} after ${via}'s ambiguous failure: tx ${r.result.transaction} already ${heldBy === OWED_ELSEWHERE ? "booked owed" : "held by another request"}; not served`);
      return owedRecovery(ctx, r.result, heldBy);
    }
    settledByRecovery(ctx, r.result);
    console.warn(`[payments] recovered ${network} settlement after ${via}'s ambiguous failure: tx ${r.result.transaction} (read on chain)`);
    return { recovered: true, result: r.result };
  }
  if (r.lateAuth) ctx.__a402LateAuth = r.lateAuth;
  console.warn(`[payments] ${network} after ${via}'s ambiguous failure: refused (${r.reason})${r.lateAuth ? "; the authorization is booked until it is read on chain" : ""}`);
  return undefined;
}
/**
 * The EIP-3009 authorization a refused payment is booked under, or null. Only
 * a `from` the payer signed: a Permit2 payment is verified on its
 * permit2Authorization, and an `authorization` block riding beside it is
 * never checked, so its `from` would book an unsigned address (filling that
 * address's per-payer bound and promising it an owed record). Such a payment
 * books nothing here (src/payer.js payerFromRequest reads it the same way).
 */
export const lateAuthOf = (ctx) => {
  const inner = ctx?.paymentPayload?.payload;
  if (!inner || typeof inner !== "object" || inner.permit2Authorization != null) return null;
  const a = inner.authorization;
  if (!a || typeof a !== "object" || typeof a.from !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a.from) || typeof a.nonce !== "string" || !a.nonce) return null;
  const vb = typeof a.validBefore === "string" || typeof a.validBefore === "number" ? a.validBefore : null;
  return { payer: a.from, nonce: a.nonce, validBefore: vb, via: "ambiguous facilitator" };
};

/** The transaction a stopping fallback named, for the late-settlement hook
 *  registered after this one (it reads the same failure context). */
function noteLateTx(ctx, transaction, via) {
  // In the rail's own format: a Solana signature or an Algorand id is kept
  // exactly as written (src/payment-reject.js railTxOf).
  const tx = ctx ? railTxOf(String(ctx?.requirements?.network || ""), transaction) : null;
  if (tx) ctx.__a402LateTx = { transaction: tx, via };
}

/**
 * True only for facilitator settle failures guaranteed NOT to have broadcast
 * on-chain (safe to re-settle elsewhere). Two classes, both refusals the
 * facilitator makes before it signs or submits anything:
 *
 *  1. An HTTP 402 from the facilitator's /settle. @x402/core's
 *     HTTPFacilitatorClient throws a SettleError carrying `statusCode` for a
 *     non-2xx JSON settle body, and a plain Error whose message reads
 *     "Facilitator settle failed (402)" for a non-JSON one; older shapes carry
 *     `status`. All three are read.
 *  2. A billing refusal on OUR facilitator account, in the facilitator's own
 *     words (src/payment-reject.js isBillingRefusalReceipt, the one
 *     classifier the 402 body and the breakers also use): PayAI's
 *     free_tier_exhausted, `insufficient_credits`, CDP's
 *     payment-method-required, the Celo facilitator's "Out of mainnet
 *     settlement funds". The facilitator checks the account balance before it
 *     signs the transfer (its published flow: when the balance cannot cover
 *     the next settlement, /settle refuses until it is topped up), so nothing
 *     reached the chain. This class holds whatever the HTTP status: the
 *     vendor turns a 200 `{success:false}` into a SettleError with a synthetic
 *     statusCode 500, and the wording, not the status, is what proves the
 *     refusal. The receipt rule still applies: an errorReason that is a
 *     verdict about the payment (insufficient_funds, transaction_failed, ...)
 *     is never relabelled billing by words in its message.
 *
 * Everything else is NOT pre-broadcast: timeouts, aborts, socket errors,
 * 5xx and any other status or wording, because there the settler may already
 * have broadcast and re-settling could double-charge the buyer. A refusal
 * that names a transaction hash is never pre-broadcast, whatever it says.
 */
export function isPreBroadcastSettleRejection(err) {
  if (!err || typeof err !== "object") return false;
  if (typeof err.transaction === "string" && err.transaction.trim()) return false;
  // An answer that could not be read is never a refusal, whatever words its
  // excerpt carries.
  if (isUnreadableSettleAnswer(err)) return false;
  if (err.status === 402 || err.statusCode === 402) return true;
  const msg = String(err.message || "");
  if (/settle failed \(402\)/i.test(msg)) return true;
  // A transport failure is ambiguous whatever text rides on it.
  if (err.name === "AbortError" || err.name === "TimeoutError" || err.code || err.cause) return false;
  return isBillingRefusalReceipt({
    success: false,
    errorReason: err.errorReason,
    errorMessage: typeof err.errorMessage === "string" && err.errorMessage ? err.errorMessage : msg,
  });
}

/**
 * A facilitator's answer that its transferWithAuthorization call REVERTED,
 * with no transaction hash: `invalid_exact_evm_transaction_failed` and the
 * contract's revert in the message. A reverted call moves no tokens and
 * leaves the EIP-3009 nonce unused, so the same signed authorization may go
 * to another facilitator, and the nonce lets at most one of them land it. A
 * facilitator whose signer has no gas answers exactly this for every payment.
 * Timeouts, transport errors and any answer naming a transaction stay
 * ambiguous and are never this.
 */
export function isRevertedAuthorizationTransfer(err) {
  if (!err || typeof err !== "object") return false;
  if (typeof err.transaction === "string" && err.transaction.trim()) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError" || err.code || err.cause) return false;
  if (String(err.errorReason || "") !== "invalid_exact_evm_transaction_failed") return false;
  const text = `${err.errorMessage || ""} ${err.message || ""}`;
  return /\btransferWithAuthorization\b"?\s+reverted/i.test(text);
}

/**
 * A settler's node refused the transaction before it was sent, and the answer
 * names no transaction. An ALLOWLIST: the answer must name at least one
 * recognized pre-broadcast refusal for the settler's own transaction, and
 * every other word in it must be a known wrapper (a reason code, "failed to
 * estimate gas", "Error"). The refusals are the settler's own gas ("gas
 * required exceeds allowance", "insufficient funds for gas * price + value"),
 * its fee ("max fee per gas less than block base fee", "fee cap less than
 * block base fee", "transaction underpriced") and its signer's nonce ("nonce
 * too high"), each with the node's own address and number detail. Nothing
 * reached the chain, so the authorization is unused, like a reverted transfer.
 * Anything the list does not recognize goes to the chain read: a revert in
 * any spelling (AuthorizationUsed(), AuthorizationCanceled, "out of gas",
 * revert data), a used or canceled authorization, a bare "failed to estimate
 * gas", "replacement transaction underpriced" (a pending send may be this
 * payment) and "nonce too low" (it can follow the settler's own landed send;
 * our own relayer reads authorizationState under its lock instead,
 * src/robinhood-relayer.js). Timeouts, transport errors and any answer naming
 * a transaction are never this.
 */
const NOTHING_SENT_REFUSALS = [
  /\bgas required exceeds allowance(?:\s*\(\d+\))?/g,
  /\binsufficient funds for gas \* price \+ value(?::? address 0x[0-9a-f]{1,40},? have \d+ want \d+)?/g,
  /\bmax fee per gas less than block base fee(?::? address 0x[0-9a-f]{1,40},? maxfeepergas: \d+,? basefee: \d+)?/g,
  /\bfee cap less than block base fee(?::? address 0x[0-9a-f]{1,40},? gasfeecap: \d+,? basefee: \d+)?/g,
  /(?<!replacement )\btransaction underpriced\b/g,
  /\bnonce too high(?::? address 0x[0-9a-f]{1,40},? tx: \d+,? state: \d+)?/g,
];
const NOTHING_SENT_WRAPPERS = /\b(?:(?:failed|unable|cannot|could not) (?:to )?estimate gas|gas estimation (?:failed|error)|estimategas (?:failed|error)|unexpected_settle_error|invalid_exact_evm_transaction_failed|settlement failed|error)\b/g;
export function isNothingSentNodeRefusal(err) {
  if (!err || typeof err !== "object") return false;
  if (typeof err.transaction === "string" && err.transaction.trim()) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError" || err.code || err.cause) return false;
  if (isUnreadableSettleAnswer(err)) return false;
  const reason = String(err.errorReason || "").trim();
  if (isUsedAuthorizationReason(reason) || isUsedAuthorizationReason(String(err.errorMessage || ""))) return false;
  let rest = `${reason} ${err.errorMessage || ""} ${err.message || ""}`.toLowerCase();
  let named = false;
  for (const re of NOTHING_SENT_REFUSALS) rest = rest.replace(re, () => { named = true; return " "; });
  if (!named) return false;
  // Every word left must be a known wrapper; anything else reads the chain.
  return /^[\s:;,.()-]*$/.test(rest.replace(NOTHING_SENT_WRAPPERS, " "));
}

// Networks settled through an operator-listed facilitator list, where the
// reverted-transfer answer and a graceful refusal with no verdict pass to the
// next listed facilitator. Their facilitators settle by EIP-3009 only and each
// pays its own gas, so a revert there is most often one facilitator's empty
// gas wallet, which the next one does not share. Elsewhere a revert is left
// to stop the chain as before.
const REVERT_RETRY_NETWORKS = new Set([ROBINHOOD_CAIP2, INK_CAIP2]);

// The payment's authorization (or the payload) -> true while the last settle
// answer a client wrapped by markGracefulRefusals gave for it was a graceful
// {success:false} (HTTP 200). @x402/core turns that answer into the same
// SettleError(500) an HTTP 500 with a JSON body throws, so the failure hook
// reads the difference here. Keyed like the pending-settle notes: a scheme
// that enriches the settle payload copies it but keeps the authorization.
const gracefulRefusals = new WeakMap();
const refusalKeyOf = (payload) => {
  if (!payload || typeof payload !== "object") return null;
  const a = payload.payload?.authorization;
  return a && typeof a === "object" ? a : payload;
};
/** Wrap a facilitator client's settle so its graceful refusals are noted. */
export function markGracefulRefusals(client) {
  if (!client || typeof client.settle !== "function" || client.settle.__a402GracefulNoted) return client;
  const orig = client.settle;
  const wrapped = async function settle(payload, ...rest) {
    const k = refusalKeyOf(payload);
    if (k) gracefulRefusals.delete(k);
    const result = await orig.call(this ?? client, payload, ...rest);
    if (k && result && result.success === false) gracefulRefusals.set(k, true);
    return result;
  };
  wrapped.__a402GracefulNoted = true;
  client.settle = wrapped;
  return client;
}
/** True when the last answer for this payment from a marked client was a graceful refusal. */
export function gracefulRefusalOf(payload) {
  const k = refusalKeyOf(payload);
  return !!k && gracefulRefusals.get(k) === true;
}

/** May this settle refusal go to the next facilitator on `network`? */
export function isRetryableSettleRefusal(err, network) {
  // A compliance refusal goes to no other settler (src/settle-compliance.js).
  if (isComplianceSettleRefusal(err)) return false;
  if (isPreBroadcastSettleRejection(err)) return true;
  return REVERT_RETRY_NETWORKS.has(String(network || "")) && (isRevertedAuthorizationTransfer(err) || isNothingSentNodeRefusal(err));
}

/**
 * On Robinhood and Ink (REVERT_RETRY_NETWORKS), a listed facilitator's failed answer
 * that names no transaction, carries a reason, and whose reason is not a
 * verdict about the buyer's payment (src/settle-verdict.js: bad signature,
 * balance, a used nonce or authorization, an expired window, as a code or in
 * words). A facilitator that answers in its own words ("relay unavailable")
 * gives exactly this. It passes to the next listed facilitator only; the
 * settle-failure hook reads it on chain when none of them settles it.
 * A graceful answer with an empty reason reaches the hook as @x402/core's
 * "Settlement failed", which names no verdict, so it passes on too; only an
 * error object with no errorReason at all does not. Transport failures and
 * the refusals the other rules already pass on are not this.
 */
export function isListedPassOnRefusal(err, network) {
  if (!REVERT_RETRY_NETWORKS.has(String(network || ""))) return false;
  if (!err || typeof err !== "object") return false;
  if (typeof err.transaction === "string" && err.transaction.trim()) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError" || err.code || err.cause) return false;
  const reason = String(err.errorReason || "").trim();
  if (!reason) return false;
  if (isComplianceSettleRefusal(err)) return false;
  if (isRetryableSettleRefusal(err, network)) return false;
  // A used or canceled authorization goes to no other settler, whatever its
  // spelling; the outage read finds the transfer on chain.
  if (isUsedAuthorizationReason(reason)) return false;
  return !isPaymentVerdictReason(reason);
}

/** Pull the human-meaningful bits out of a facilitator error (its message
 *  embeds the facilitator's JSON body — errorMessage, errorLink, correlationId)
 *  so the server log names the cause instead of a bare stack. */
export function summarizeFacilitatorError(err) {
  if (!err) return "unknown error";
  const msg = String(err.message || err);
  const brace = msg.indexOf("{");
  if (brace >= 0) {
    try {
      const body = JSON.parse(msg.slice(brace));
      const bits = [];
      if (body.errorMessage) bits.push(body.errorMessage);
      if (body.errorType) bits.push(`type=${body.errorType}`);
      if (body.errorLink) bits.push(body.errorLink);
      if (body.correlationId) bits.push(`correlationId=${body.correlationId}`);
      if (bits.length) return `${msg.slice(0, brace).trim()} ${bits.join(" | ")}`;
    } catch {
      /* truncated/partial JSON body — fall through to the raw message */
    }
  }
  // NETWORK-LEVEL failures arrive as the bare string "fetch failed" - undici
  // flattens every one of them to that, and hangs the real reason off
  // `err.cause`. A DNS failure and a refused connection are byte-identical
  // without it (verified: both log `message="fetch failed"`, one carries
  // code=ENOTFOUND syscall=getaddrinfo, the other nothing at all).
  //
  // That is why a Monad settle failure read as an unknowable blip and got
  // written off as "transient". It was not unknowable; the field that would
  // have named it was being dropped one line before it was logged. A cause we
  // discard is not a cause we do not have.
  const cause = err?.cause;
  // Happy Eyeballs on a dual-stack host (the Monad facilitator has both A and
  // AAAA behind Cloudflare) can fail every address and hand back an
  // AggregateError. Its `.errors` is where the per-address reason lives; the
  // wrapper itself carries no code, so without this branch a dual-stack
  // failure still logs as bare "fetch failed" - the exact shape being fixed.
  if (Array.isArray(cause?.errors) && cause.errors.length) {
    const subs = cause.errors.slice(0, 3).map((e) =>
      [e?.code, e?.address && `address=${e.address}`, e?.port && `port=${e.port}`].filter(Boolean).join(" ")
    ).filter(Boolean);
    if (subs.length) return `${msg.slice(0, 140)} [all addresses failed: ${subs.join(" | ")}]`;
  }
  if (cause) {
    const bits = [cause.code, cause.syscall && `syscall=${cause.syscall}`,
      cause.errno !== undefined && `errno=${cause.errno}`,
      cause.address && `address=${cause.address}`, cause.port && `port=${cause.port}`,
      // A nested cause is where TLS and proxy errors put the real reason.
      cause.cause?.code && `inner=${cause.cause.code}`,
      !cause.code && cause.message && `cause="${String(cause.message).slice(0, 80)}"`,
    ].filter(Boolean);
    if (bits.length) return `${msg.slice(0, 160)} [${bits.join(" ")}]`;
  }
  return msg.slice(0, 240);
}

// On Solana, a USDC transfer to a wallet with no USDC token account fails
// on-chain SIMULATION (InstructionError: InvalidAccountData) — so every
// buyer's payment bounces while the 402 looks perfectly healthy, and nothing
// on the seller's side ever errors. The fix is one-time and trivial (send the
// wallet any amount of USDC to create its token account), but invisible until
// someone decodes a facilitator rejection — this exact trap ate the first day
// of Solana support. Best-effort, fire-and-forget: RPC flake must not affect
// boot, and Railway egress may not reach public Solana RPCs at all.
const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
function warnIfSolanaTokenAccountMissing(owner) {
  (async () => {
    const res = await fetch(defaultSolanaRpcs()[0], {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner",
        params: [owner, { mint: SOLANA_USDC_MINT }, { encoding: "jsonParsed" }],
      }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await readJsonCapped(res);
    if (Array.isArray(j?.result?.value) && j.result.value.length === 0) {
      console.warn(
        `WARNING: Solana payTo ${owner} has NO USDC token account - every buyer's Solana ` +
          "payment will fail on-chain simulation (InvalidAccountData) until one exists. " +
          "One-time fix: send this address any amount of USDC on Solana to create it."
      );
    }
  })().catch(() => { /* best-effort — never affects boot */ });
}

async function resolvePayAIFacilitatorConfig() {
  // URL-override parity with every other facilitator (CELO_/MONAD_/ROBINHOOD_/
  // SOLVADOR_/STELLAR_/ALGORAND_FACILITATOR_URL are all env-overridable) —
  // PayAI was the only one whose endpoint couldn't be pointed at a stub, which
  // is what scripts/test-supported-guard.js needs to boot a fully offline
  // multi-facilitator server. Unset = stock @payai/facilitator config.
  if (process.env.PAYAI_FACILITATOR_URL) {
    console.log(`Facilitator client PayAI at ${process.env.PAYAI_FACILITATOR_URL} (URL override; tried after CDP on chains CDP lists)`);
    return { url: process.env.PAYAI_FACILITATOR_URL };
  }
  if (process.env.PAYAI_API_KEY_ID && process.env.PAYAI_API_KEY_SECRET) {
    const { createFacilitatorConfig } = await import("@payai/facilitator");
    console.log("Facilitator client PayAI (authenticated; tried after CDP on chains CDP lists)");
    return createFacilitatorConfig(process.env.PAYAI_API_KEY_ID, process.env.PAYAI_API_KEY_SECRET);
  }
  // PayAI keyless: from 2026-09-21 the free allowance is a LIFETIME credit
  // grant per receiving wallet, and each settlement draws credits by chain
  // (docs read 2026-09-18). Past it /settle answers 403
  // free_tier_exhausted. The keyed branch above bills prepaid credits instead;
  // heartbeat.yml's credit watch counts the draw-down either way.
  const { facilitator } = await import("@payai/facilitator");
  console.log("Facilitator client PayAI (keyless; tried after CDP on chains CDP lists)");
  return facilitator;
}

/** Coinbase CDP facilitator config, or null when the keys aren't set. CDP
 *  settles on Base (fee-free) and indexes discoverable endpoints in the
 *  x402 Bazaar — it's the facilitator Base settlement should always prefer. */
async function resolveCdpFacilitatorConfig() {
  // URL override, same parity PAYAI_FACILITATOR_URL has: an offline test can
  // boot the production facilitator ORDER (CDP first, PayAI second) against
  // two local stubs. Unset in production, where the keyed config below runs.
  if (process.env.CDP_FACILITATOR_URL) {
    console.log(`Facilitator: CDP at ${process.env.CDP_FACILITATOR_URL} (URL override)`);
    return { url: process.env.CDP_FACILITATOR_URL };
  }
  if (!(process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET)) return null;
  // src/cdp-facilitator.js builds the same config @coinbase/x402 did, on the
  // CDP kit's JWT minter (scripts/test-cdp-facilitator.js).
  const { cdpFacilitatorConfig } = await import("./cdp-facilitator.js");
  console.log("Facilitator: Coinbase CDP (Bazaar discovery enabled)");
  return cdpFacilitatorConfig(process.env.CDP_API_KEY_ID, process.env.CDP_API_KEY_SECRET);
}

async function resolveFacilitatorConfig(network) {
  const cdp = await resolveCdpFacilitatorConfig();
  if (cdp) return cdp;
  if (process.env.FACILITATOR_URL) {
    console.log(`Facilitator: ${process.env.FACILITATOR_URL}`);
    return { url: process.env.FACILITATOR_URL };
  }
  if (network !== "base-sepolia") {
    throw new Error(
      `Network is "${network}" but no facilitator is configured. ` +
        "Set CDP_API_KEY_ID + CDP_API_KEY_SECRET (free at portal.cdp.coinbase.com) " +
        "or FACILITATOR_URL. The default x402.org facilitator only supports base-sepolia testnet." +
        (network === "robinhood" ? " For Robinhood Chain/USDG, set ROBINHOOD_FACILITATOR_URL." : "")
    );
  }
  console.log("Facilitator: default (x402.org, testnet)");
  return undefined;
}
