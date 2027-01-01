// Top-level discovery & trust surfaces - the two things that make an agent (or a
// discovery layer) PICK this x402 seller over the thousands in the index:
//
//   1. serviceManifest()  → GET /.well-known/x402  - one fetch that describes the
//      whole service: identity, the open-source/self-hostable wedge, every
//      payment option (x402 networks + proof-of-work), the capability map, the
//      MCP connector, the machine-readable surfaces, and the trust signals.
//      Per-resource payment terms still live in each endpoint's HTTP 402 and the
//      x402 Bazaar; this is the convenience index that ties them together.
//
//   2. reliabilityReport() → GET /api/reliability - the "is this seller safe to
//      depend on" surface: uptime, calls served, on-chain revenue proof, and the
//      operational guarantees (tested-before-deploy, 15-min heartbeat, daily paid
//      canary, deterministic, non-custodial) each with a URL to verify it.
//
// Both are pure functions of already-computed state - no network, no secrets.

import { serviceName } from "./own-copy.js";
import { maxOf, minOf } from "./spread-safe.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { frontDoorOneLine } from "./front-door.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { toolList, CATEGORIES } from "./pages.js";
import { SKILL_PACKS } from "./skills.js";
import { challengeUrlHelp } from "./pow.js";
import { mppMethodsSummary } from "./mpp-offers.js";
import { railKey, liveRails } from "./rails.js";
import { cashcatAcceptOn } from "./cashcat-accept.js";
import { agentReportPriceRange, cardReportPriceRange, reportLadderProse } from "./report-tiers.js";
import { HUMAN_PRODUCTS } from "./human-checkout.js";
import { MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
import { CRAWL_INTERVAL_SECONDS, DISCOVERY_INTERVAL_SECONDS } from "./crawl-cadence.js";

import { REPO_URL } from "./repo-link.js";
import { MCP_REGISTRY_SEARCH_URL } from "./org-profiles.js";
import { officialSurfacesDocument } from "./official-surfaces.js";
import { meteredSkip as countMeteredSkip } from "./metered-slugs.js";
import { creditsSalesEnabled, creditsPrepaymentPhrase, keyOrWalletPhrase } from "./credits-sales.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";
import { WINDOW_MS as LATE_SETTLE_WINDOW_MS, MAX_AGE_MS as LATE_SETTLE_MAX_AGE_MS } from "./late-settlements.js";
import { settledHoldText, settledValidityHoldText, CONSUMED_VALIDITY_MARGIN_MS } from "./replay-guard.js";
import { firstCallAllowanceEnabled } from "./first-call-allowance.js";
import { linkIdentityPerkEnabled } from "./link-identity.js";
import { returningWalletEnabled, returningWalletDataHandling, WALLET_HINT_HEADER } from "./returning-wallet.js";
import { lifetimeMs as priceWebhookLifetimeMs } from "./price-webhooks.js";
import { publicIndexManifest } from "./facilitator-public-index.js";
import { referralOffered } from "./referral-gate.js";
import { GOOD_READ_MAX_MS, SETTLED_MARK_MS, COVER_WALLETS_MAX, sharedWindowMs } from "./inflight-cover.js";
import { gatewayOfferPublic } from "./gateway-nanopayments.js";
import { toolReliabilityEnabled, TOOL_RELIABILITY_PATH } from "./tool-reliability.js";
import { frontDoorLead } from "./front-door-copy.js";
import { taskTableLines } from "./task-table.js";
import { operatorIdentity, isHostedService, HOSTED_ORIGIN, SOFTWARE_NAME } from "./operator-identity.js";
const REPO = REPO_URL;
// Marks a claim that is a fact about the hosted service alone (a symbol key:
// it never reaches the JSON).
const HOSTED_ONLY = Symbol("hostedOnly");
const MAINTAINER = { name: "Havok Holdings LLC", email: "help@agent402.tools", url: REPO };
// A server that is not the hosted service names its own operator, and says so
// in words when no name is set: the hosted maintainer never labels a copy run
// by someone else (src/operator-identity.js).
function maintainerOf(baseUrl) {
  const who = operatorIdentity(baseUrl);
  if (who.hosted) return MAINTAINER;
  return { name: who.name || null, email: who.contactEmail || null, url: baseUrl, note: who.sentence };
}
/** What a non-hosted server says about the software it runs, in place of the
 *  hosted service's list of official packages and endpoints. */
export function softwareNotice() {
  return {
    name: SOFTWARE_NAME,
    note: `This server runs the open source ${SOFTWARE_NAME} software. It is not the hosted service at ${new URL(HOSTED_ORIGIN).host} and is not operated or endorsed by that service's publisher.`,
    repository: REPO,
    license: "AGPL-3.0-or-later",
  };
}

/** The manifest's `instructions`: agent-readable guidance (the field the
 *  x402 discovery readers show an agent): how a call is paid, the task table
 *  with each price from the catalog, and the settlement rule with its
 *  settle-first sentence. */
export function manifestInstructions(catalog) {
  const lines = taskTableLines(catalog);
  return [
    "Call a route unauthenticated: it answers HTTP 402 with the price (x402 PAYMENT-REQUIRED, and MPP WWW-Authenticate: Payment where offered); pay from a wallet and send the same request again.",
    ...(lines.length ? ["What to call:", ...lines.map((l) => `- ${l}`)] : []),
    `Every price is in GET /api/pricing and quoted in the 402. Pure-CPU tools are also free with proof-of-work (GET /api/pow). On x402 a payment settles only on a response under 400 (exceptions in /terms).${SETTLE_FIRST_SENTENCE ? ` ${SETTLE_FIRST_SENTENCE}` : ""}`,
  ].join("\n");
}

/** A dollar figure exactly as priced: cents at a cent or more ($3.30, $0.50),
 *  and every significant sub-cent digit ($0.0005, $0.0025), never rounded. */
function exactUsd(n) {
  const [i, f = ""] = Number(n).toFixed(6).replace(/0+$/, "").split(".");
  return `$${i}.${f.padEnd(2, "0")}`;
}

function priceRange(prices) {
  const nums = prices.filter((n) => n > 0);
  if (!nums.length) return null;
  const lo = minOf(nums);
  const hi = maxOf(nums);
  const fmt = exactUsd;
  return lo === hi ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}`;
}

/** Per-category rollup: count, price range, and whether any tool is compute-payable. */
function capabilityMap(catalog, powSlugs) {
  const tools = toolList(catalog);
  return Object.entries(CATEGORIES)
    .map(([key, { label }]) => {
      const inCat = tools.filter((t) => t.category === key);
      if (!inCat.length) return null;
      const prices = inCat.map((t) => parseFloat(String(t.price).replace(/[^0-9.]/g, "")) || 0);
      return {
        key,
        label,
        tools: inCat.length,
        priceRange: priceRange(prices),
        computePayable: inCat.some((t) => powSlugs.has(t.slug)),
      };
    })
    .filter(Boolean);
}

/**
 * The canonical machine-readable summary of this service, served at
 * /.well-known/x402. Designed so a discovery agent can decide "use this seller"
 * from a single GET, then drill into /openapi.json or each route's 402 for terms.
 */
/** Each resource address of the catalog with the methods of the routes served at it. */
function resourceUrls(catalog, baseUrl) {
  const byUrl = new Map();
  for (const route of Object.keys(catalog)) {
    const [method, path] = route.split(" ");
    const url = `${baseUrl}${path || route}`;
    if (!byUrl.has(url)) byUrl.set(url, []);
    byUrl.get(url).push(path ? method : "");
  }
  return byUrl;
}

export function serviceManifest({ baseUrl, network, networks, wallet, walletName, payToByNetwork = null, payToByRoute = null, catalog, toolCount, powSlugs, powDifficulty, prices, capDropped = null }) {
  const powEligible = [...powSlugs];
  // The chains this instance takes, from the networks it enabled at boot (not
  // the full rail table): a self-host on one chain names one chain.
  const enabled = new Set((networks || []).map((n) => String(n).toLowerCase()));
  const rails = liveRails().filter((r) => enabled.has(railKey(r)));
  const usdcRails = rails.filter((r) => r.asset === "USDC").map((r) => r.name);
  const otherRails = rails.filter((r) => r.asset !== "USDC");
  const railsNote = `x402 settlements use ${[usdcRails.length ? `USDC on ${usdcRails.join(", ")}` : "", ...otherRails.map((o) => `${o.asset}${o.asset === "USDG" ? " (Global Dollar)" : ""}${o.asset === "USDG" && cashcatAcceptOn() ? " or CASHCAT" : ""} on ${o.name}`)].filter(Boolean).join("; plus ")}.${rails.some((r) => r.chainId) ? " Gas is sponsored by the facilitator on EVM chains - callers need only the stablecoin." : ""}${cashcatAcceptOn() && rails.some((r) => r.caip2 === "eip155:4663") ? " CASHCAT on Robinhood Chain is paid through Permit2: the wallet approves Permit2 once (its own gas), then signs each payment." : ""}`;
  // Prices named in prose are read from the price table, never typed.
  const usdOf = (slug) => (prices && Number(prices[slug]) > 0 ? exactUsd(Number(prices[slug])) : null);
  const chatFrom = usdOf("v1-chat-nano"), embedAt = usdOf("v1-embeddings");
  const gatewayPrices = [chatFrom ? `flat-priced chat from ${chatFrom}/call` : "", embedAt ? `embeddings ${embedAt}` : ""].filter(Boolean).join(", ");
  const manifest = {
    spec: "agent402-service-manifest/1",
    // x402scan compatibility (Merit-Systems/x402scan docs/DISCOVERY.md): its
    // /.well-known/x402 fan-out wants `version: 1` + a `resources` URL array.
    // Additive - everything below remains the richer agent-facing manifest.
    version: 1,
    // Dedupe by URL, not by catalog key: a handful of tools (e.g. /api/memory)
    // are registered twice in the catalog, once per HTTP method (GET read,
    // POST write) - x402scan's discovery format wants a flat resource-URL
    // list, not a method-annotated one (openapi.json already carries that),
    // so the honest fix here is "list the URL once" rather than emitting the
    // same address twice with no way for a consumer to tell why.
    resources: [...new Set(Object.keys(catalog).map((route) => `${baseUrl}${route.split(" ")[1] || route}`))],
    // The list above holds each address once and `capabilities.tools` counts
    // routes, so the two differ by the routes that share an address. Stated
    // here in fields, so a reader that compares the counts finds why.
    resourceCount: resourceUrls(catalog, baseUrl).size,
    resourcesSharedByRoutes: [...resourceUrls(catalog, baseUrl)].filter(([, methods]) => methods.length > 1).map(([url, methods]) => ({ url, methods })),
    // The other part of the difference: a route sold from a prepaid credits
    // key only takes no x402 payment, so it is counted in `capabilities.tools`
    // and /api/pricing (marked `paymentMethods: ["credits"]` there) and is not
    // a resource here. Present only when there is one.
    ...(Number(toolCount) > Object.keys(catalog).length ? { routesPaidFromCreditsOnly: { count: Number(toolCount) - Object.keys(catalog).length, note: "Counted in capabilities.tools and listed on /api/pricing with paymentMethods [\"credits\"]; not an x402 resource, so not in resources." } } : {}),
    about: `${REPO}#agent402-in-the-x402-ecosystem`,
    name: serviceName(),
    // The owner's lead (src/positioning.js via src/front-door-copy.js), word
    // for word, and the agent guidance the x402 discovery readers show; the
    // ownership proofs, when configured and verified, are added where the
    // manifest is served (src/ownership-proofs.js).
    description: frontDoorLead({ mpp: mppMethodsSummary().enabled }),
    instructions: manifestInstructions(catalog),
    summary:
      `${frontDoorOneLine(catalog)} Agent402.Tools: 500+ pay-per-call tools for AI agents in one integration, over HTTP or MCP (the applied layer of Agentic Finance) - browser, search, PDFs, images, OCR, live financial/crypto/macro data, SEC EDGAR, ${SKILL_PACKS.length} curated multi-tool skill packs callable as MCP prompts, wallet-keyed memory, and an OpenAI-compatible LLM gateway at /v1 (${gatewayPrices ? `${gatewayPrices} - ` : ""}${keyOrWalletPhrase()}). Free via proof-of-work, or pay per call in USDC via x402 or over MPP (native Tempo, Base/Celo USDC, cards on routes of $0.50 or more).`,
    // The MPP methods the 402 offers, in its order (src/mpp-offers.js - the
    // same source /openapi.json x-payment-info and /llms.txt read).
    mpp: mppMethodsSummary(),
    homepage: baseUrl,
    repository: REPO,
    openSource: true,
    selfHostable: true,
    license: "AGPL-3.0-or-later",
    maintainer: maintainerOf(baseUrl),
    // The official packages and endpoints (src/official-surfaces.js): the same
    // list /company shows. Only the hosted service carries it: on a server
    // run by someone else it would read as that server being the official
    // one, so such a server names the software it runs instead.
    ...(isHostedService(baseUrl) ? { official: officialSurfacesDocument() } : { software: softwareNotice() }),
    // Programmatic buyers get their terms notice here, in llms.txt, and on
    // /v1/models - use of the service constitutes acceptance (see /terms).
    termsOfService: `${baseUrl}/terms`,
    privacyPolicy: `${baseUrl}/privacy`,
    // Base ecosystem metadata - the builder code links on-chain settlements to
    // this app in the Base builder program; the app ID is our registered Base
    // MCP plugin identifier. Both are optional (env-gated / static).
    ...(process.env.BASE_BUILDER_CODE ? { builderCode: process.env.BASE_BUILDER_CODE } : {}),
    // The registered app id is the hosted service's; no other server carries it.
    ...(isHostedService(baseUrl) ? { baseApp: "6a3dd86ca341d86b910769fb" } : {}),
    ecosystem: {
      chains: rails.map((r) => r.name),
      primaryChain: "Base",
      primaryChainId: 8453,
      currency: "USDC",
      protocol: "x402",
      note: railsNote,
      // The note above is catalog-wide; these routes take fewer chains, and an
      // agent should learn that here rather than from a refused payment.
      restrictedRoutes: "Identity-bound routes (the payer's signed EIP-3009 authorization is the identity) and long-running routes settle on EVM chains only; credits and Tempo are refused on the identity-bound ones. /api/pricing lists each restricted route's networks, and its 402 offers only those.",
    },
    // Positive, machine-readable summary of what Agent402 offers: open and
    // self-hostable, the whole catalog in one integration, and it owns the
    // other side of the protocol too (pay-per-crawl).
    differentiators: [
      "Open-source and self-hostable - read every line, run it yourself (AGPL-3.0).",
      `One integration covers all 500+ tools - no per-service SDKs or signups.`,
      // Prices read from the product tables, never typed; credits are not on sale.
      `People pay too: finished reports by card at /reports (${cardReportPriceRange(HUMAN_PRODUCTS).text} by card; an agent pays the tool price per call, ${agentReportPriceRange().text} for the model-backed reports) ${monitorSalesEnabled() ? ` and monitors at /monitors (${reportLadderProse({ monitorProducts: MONITOR_PRODUCTS }).monthly} a month)` : ""}.`,
      "Two-sided: also ships agent402-tollbooth, an open pay-per-crawl gate for the demand side of x402.",
      "Utility tools run as code with no language model writing the answer, and every route publishes a full OpenAPI schema. The /v1 gateway (metered and flat tiers), the report products and the media tools are model-backed and say so.",
      "Free without a wallet via proof-of-work on the pure-CPU tools.",
      `${SKILL_PACKS.length} curated multi-tool workflows (skill packs) callable as MCP prompts - agents fetch the whole task template, not just one tool.`,
    ],
    twoSided: {
      tollbooth: {
        summary:
          "Open-source, self-hostable pay-per-crawl gate: charge AI crawlers per request (USDC via x402, or free proof-of-work) while humans browse free. Express middleware, reverse proxy, or edge (Cloudflare Workers / Next.js).",
        repository: `${REPO}/tree/main/tollbooth`,
        npm: "agent402-tollbooth",
      },
    },
    payment: {
      x402: {
        version: 2,
        currency: "USDC",
        networks,
        // The payment options the 16-accept cap leaves out of some routes'
        // 402 (src/public-networks.js capDroppedManifestBlock): the networks
        // those routes lose, each option with how it was cut. Absent when
        // every 402 carries every option.
        ...(capDropped ? { capDropped } : {}),
        primaryNetwork: network,
        priceRange: priceRange(Object.values(prices)),
        payTo: wallet || null,
        payToName: walletName || null,
        // The EVM payTo above serves every EVM rail; Solana, Stellar and
        // Algorand settle to their own addresses (each 402 carries the exact
        // one per accept). Listed here so a reader of the manifest alone does
        // not conclude a non-EVM rail pays to an EVM address (an outside
        // reader did, 2026-09-03). Only rails with a configured address appear.
        ...(payToByNetwork && Object.keys(payToByNetwork).length ? { payToByNetwork } : {}),
        // The routes whose 402 names a different payee on some network, keyed
        // by resource URL then CAIP-2 network (src/payments.js payToForRoute,
        // the function the 402 builder calls). Absent when every route
        // settles to the payees above.
        ...(payToByRoute && Object.keys(payToByRoute).length
          ? {
            payToByRoute,
            payToNote: "The routes in payToByRoute are the router tiers: on the networks listed there they settle to the router's own spending wallet, the wallet that pays the outside sellers they buy from. Every other route and network settles to payTo / payToByNetwork.",
          }
          : {}),
        // A sentence, not a boolean: a boolean cannot carry the exception, and the
        // exception is real (prepaid card credits and card-paid reports are held
        // balances; see /security). Same rule as `deterministic` and
        // `testedBeforeEveryDeploy`, pinned by test-copy-absolutes.
        nonCustodial: `on the x402 and MPP rails these tools never hold, receive, sign or send funds: a payment settles wallet to wallet through the facilitator. Prepaid credits (${creditsSalesEnabled() ? "sold at /credits" : "not on sale; issued keys still spend"}) are the one prepaid balance, a prepayment for our own services; card reports and monitors are ordinary card charges; see /security.`,
        ...(process.env.BASE_BUILDER_CODE ? { builderCode: process.env.BASE_BUILDER_CODE } : {}),
      },
      proofOfWork: {
        summary: "No wallet? Solve a single-use sha256 puzzle (a fraction of a second of CPU) - no money, no AI tokens, no model involved.",
        difficultyBits: powDifficulty,
        eligibleTools: powEligible.length,
        challengeUrl: `${baseUrl}/api/pow/challenge`,
        ...challengeUrlHelp(baseUrl),
        info: `${baseUrl}/api/pow`,
      },
      // Data minimisation on the payment path (machine-readable so a
      // compliance-aware buyer can verify posture before transacting). The
      // list names every field of a payment the server reads and why; it once
      // named only authorization.from while the payment-identifier extension,
      // the Solana transaction's signers, the Tempo credential source and the
      // facilitator receipt's payer were all read too.
      dataHandling: {
        // The optional annotation fields (description, reason) are not read;
        // every field that IS read is named in readsOnly.
        readsAnnotationFields: false,
        retainsPaymentMetadata: false,
        readsOnly: [
          "authorization.from (signed EVM payer address, public on-chain): the identity of wallet-scoped routes and the payer recorded for a sale",
          "the payment-identifier extension, when sent: an idempotency key bound to the credential, route and body",
          ...(firstCallAllowanceEnabled() && linkIdentityPerkEnabled() ? ["a Link agent attestation token in Authorization (PrivateToken scheme), when sent: checked against Link's public keys for the first-call allowance's separate per-address count, and kept only as its SHA-256 digest for up to 400 days so it is used once"] : []),
          ...(returningWalletEnabled() ? [`the ${WALLET_HINT_HEADER} request header, when sent (an EVM address): ${returningWalletDataHandling().read}; ${returningWalletDataHandling().kept}`] : []),
          `the payment's nonce and network: as an idempotency key for a re-sent payment, held with the cached answer for up to ${Math.round(IDEM_TTL_MS / 60000)} minutes`,
          `a digest of the payment's network, signed payer and nonce: as a replay mark, kept about ${settledHoldText()} after a settled call, or until the authorization's own validBefore plus ${Math.round(CONSUMED_VALIDITY_MARGIN_MS / 60000)} minutes when that is later; for a grant that was not settled (a forgiven hang-up${firstCallAllowanceEnabled() ? ", a served first-call allowance" : ""}), whose authorization is still live on chain, until the authorization's own validBefore plus ${Math.round(CONSUMED_VALIDITY_MARGIN_MS / 60000)} minutes, which can be long when the client signs a long validity window`,
          "the paying wallet of a Solana payment (the transfer's authority) or its signers: to tell one paying wallet from another in failure telemetry, stored only as a keyed hash",
          "the source of a Tempo MPP credential (a did:pkh address): to classify the payer of a sale",
          `the payer of a price-webhook or coin-alert registration (the signed EVM payer, a credits key, a Tempo sender, the signer of a Solana, Algorand or Stellar payment; for any other credential, a digest of it): to count the subscriptions that registrant holds, stored only as a keyed digest with the subscription, until it ends (${Math.round(priceWebhookLifetimeMs() / 86_400_000)} days after the registration or its last renewal; a coin alert's, at delivery or at its own expiry) or is removed`,
          "a Tempo pull credential answered 402 after its broadcast failed, with its route, amount and the payer it names: kept until the check for a late landing ends (minutes; at most 24 hours while the chain cannot be read), so a transfer that lands after the 402 is booked as owed",
          "the payer named in the facilitator's settlement receipt: recorded with the sale when the payment itself names none we can verify",
          `an EIP-3009 authorization on an EVM chain whose settlement was answered unconfirmed, with its payer, nonce, route, amount and validBefore: kept until the check for a late landing ends (at least ${Math.round(LATE_SETTLE_WINDOW_MS / 60000)} minutes, and never before its validBefore has passed; one still open after ${Math.round(LATE_SETTLE_MAX_AGE_MS / 3600000)} hours, because the chain cannot be read or the authorization is still valid, is kept until it closes or is resolved by hand), so a transfer that lands is booked as owed`,
          "the expiry a payment names (an EVM authorization's validBefore or a Permit2 deadline, an Algorand transaction's lastValid round, the expiration ledger of a Stellar payer's signed authorization entries): read when its settlement is answered unconfirmed, so the answer can say when a new payment is safe",
          `the 402 answer and settle receipt of an x402 payment whose settlement was answered unconfirmed (other than a batched payment), under a digest of the payment's identity (network, signed payer and nonce on an EVM chain, the transaction its chain consumes on any other) with a digest of the payer's signature (on Solana, Stellar and Algorand, of the signed transaction): kept until the authorization's validBefore plus one minute (at least one minute, at most ${settledValidityHoldText()}), or a day for a payment off an EVM chain or one that names no validBefore, so the same payment sent again gets that answer back`,
          `the paying wallet's public balance of the paying token, read from a node of its chain${gatewayOfferPublic() ? " (for a batched payment, from the payment network's balance service)" : ""} before each paid call: to check that it covers the wallet's paid calls in flight; a reservation per call in flight (wallet and amount) is kept in the shared store for the life of the call, and at most ${Math.round((2 * sharedWindowMs()) / 60000)} minutes when a server stops mid-call, with a mark of when the wallet's last paid call settled, kept there ${Math.round(SETTLED_MARK_MS / 60000)} minutes; the last balance read is held in memory and used for at most ${Math.round(GOOD_READ_MAX_MS / 60000)} minutes, kept while the wallet goes on making paid calls (including while its balance cannot be read), and dropped when the wallet has been idle ${Math.round(GOOD_READ_MAX_MS / 60000)} minutes with no paid call in flight (at a later paid call to the server, which clears the longest idle wallets a few at a time), sooner when the server holds ${COVER_WALLETS_MAX} wallets (the longest idle first), or on restart`,
          ...(referralOffered() ? [
            `on a referral link, the referral token the link carries (it identifies the reviewer): returned in the payment request and sent to the referral network's payment service with the payment, and kept inside the signed payment for up to ${Math.round(IDEM_TTL_MS / 60000)} minutes`,
            `on a referral link, the buyer agent id, when sent: returned in the payment request and sent to the referral network's payment service with the payment, and kept inside the signed payment for up to ${Math.round(IDEM_TTL_MS / 60000)} minutes`,
          ] : []),
        ],
        retains: "each sale's payer address, settlement transaction, route and price, in the sales ledger; the ledger's payer list is not published, while pages that show individual on-chain payments show them as the chain records them (shortened payer addresses), see /terms",
        note: "The optional x402 annotation fields description and reason are not read, logged or retained. On a refused payment the resource URL the payment names is recorded in failure telemetry.",
        policy: `${baseUrl}/privacy`,
        // While FACILITATOR_PUBLIC_INDEX_CHAINS lists a chain: the chains on
        // which the settling facilitator publishes each settlement on its
        // public index, its hosts, and the paragraph that describes it.
        ...(publicIndexManifest(baseUrl) ? { publicSettlementIndex: publicIndexManifest(baseUrl) } : {}),
      },
    },
    capabilities: {
      tools: toolCount,
      categories: capabilityMap(catalog, powSlugs),
    },
    // Curated multi-tool workflows ("skill packs"). Each pack composes 5–7
    // catalog tools into a Claude-ready task template for jobs that no single
    // tool covers (e.g. "audit a domain", "diagnose deliverability"). Callable
    // as MCP prompts (prompts/list → prompts/get) or via plain HTTP. Same
    // discovery wedge as `capabilities.tools` but at the *task* granularity.
    workflows: {
      count: SKILL_PACKS.length,
      indexHtml: `${baseUrl}/skills`,
      index: `${baseUrl}/api/skill-packs.json`,
      promptHttp: `${baseUrl}/api/skill-packs/{slug}/prompt`,
      mcpPromptsHint: "On the MCP connector, call prompts/list then prompts/get { name: '<slug>', arguments: {…} } - same slugs as below.",
      items: SKILL_PACKS.map((p) => ({
        slug: p.slug,
        title: p.title,
        toolCount: (p.toolSlugs || []).length,
        url: `${baseUrl}/skills/${p.slug}`,
        promptName: p.slug,
      })),
    },
    mcp: {
      remoteConnector: `${baseUrl}/mcp`,
      remoteNote: "Streamable HTTP, no auth - paste into any MCP host that accepts a custom remote connector. Pure-CPU tools run free (rate-limited).",
      package: "agent402-mcp",
      registry: MCP_REGISTRY_SEARCH_URL,
    },
    machineReadable: {
      openapi: `${baseUrl}/openapi.json`,
      pricing: `${baseUrl}/api/pricing`,
      llmsTxt: `${baseUrl}/llms.txt`,
      stats: `${baseUrl}/api/stats`,
      reliability: `${baseUrl}/api/reliability`,
      // Resolve a task to the right tool in one call (skip the exploration step).
      findTool: `${baseUrl}/api/find?q={task}`,
      // The same search at the site search path (GET ?q= or QUERY with the task in the body).
      siteSearch: `${baseUrl}/.well-known/search?q={task}`,
      // Public on-chain ranking of x402 sellers by Base USDC settled volume.
      // A top-N slice per request (25 default, 50 ceiling unauthenticated);
      // `totalSellers` in the response carries how many are ranked in all.
      leaderboard: `${baseUrl}/api/leaderboard`,
    },
    // Neutral cross-seller discovery surface - same router we use ourselves,
    // exposed as a public API so any x402 buyer can find the cheapest healthy
    // tool across the whole ecosystem (not just our catalog). `include=external`
    // explicitly excludes us from the results. With our catalog included our own
    // rows are treated differently in the ways the answer's `neutrality` names,
    // and `routerNote` says so beside the address (neutralRouter is a field
    // name readers already use, so it stays).
    discovery: {
      spec: "x402-discovery/1",
      neutralRouter: `${baseUrl}/api/route`,
      routerNote: "include=external leaves our own catalog out of the ranking; with it included, the answer's neutrality field says where our own rows are treated differently",
      sellerIndex: `${baseUrl}/api/index`,
      sellerIndexHtml: `${baseUrl}/marketplace`,
      // On-chain ranking of Bazaar sellers by Base USDC settled volume, head
      // of the board first - a ranked page, never the whole board in one GET.
      // Same router, different sort key - closes the loop on discovery: find a
      // tool, route to a seller, see who's most used.
      leaderboard: `${baseUrl}/api/leaderboard`,
      leaderboardHtml: `${baseUrl}/leaderboard`,
      // The MPP side of the same primitives: a live-verified index of sellers
      // speaking WWW-Authenticate: Payment (with the payment offers their real
      // 402 makes), and an on-chain ranking by inbound USDC.e transfers on Tempo
      // to each seller's live recipient (`routable` = the router will pay them).
      mppSellerIndex: `${baseUrl}/api/mpp-index`,
      mppSellerIndexHtml: `${baseUrl}/mpp-marketplace`,
      mppLeaderboard: `${baseUrl}/api/mpp-leaderboard`,
      // The leaderboard primitive ships on three equivalent surfaces so an
      // agent can consume it however it already talks to Agent402. The HTTP
      // endpoint is the source of truth; the MCP tool and SDK method are thin
      // proxies that hit it. Naming them here as a typed shape (instead of
      // only prose in llms.txt) lets cross-protocol routers dispatch on it.
      leaderboardSurfaces: {
        http: `${baseUrl}/api/leaderboard`,
        ...(process.env.AGENT402_SHOW_ROUTER === "1" ? { mcpTool: "sellers.list" } : {}),
        sdkMethod: "topSellers",
      },
      includeOptions: ["all", "external", "local"],
      // Same lens as the HTML toggle on /leaderboard.
      // `usd` = total USDC settled (default); `calls` = raw call count.
      sortOptions: ["usd", "calls"],
      example: {
        method: "POST",
        url: `${baseUrl}/api/route`,
        body: { query: "ocr image", top: 3, include: "external" },
      },
      sources: ["self", "public x402 discovery registry"],
      // Read from the crawler's own timers; "crawl: 300" stood here while the
      // crawler ran every 1800 s.
      refreshSeconds: { discovery: DISCOVERY_INTERVAL_SECONDS, crawl: CRAWL_INTERVAL_SECONDS, leaderboard: 3600 },
    },
    trust: {
      onchainRevenueProof: wallet
        ? `${network === "base-sepolia" ? "https://sepolia.basescan.org" : "https://basescan.org"}/address/${wallet}#tokentxns`
        : null,
      namedMaintainer: isHostedService(baseUrl) ? MAINTAINER.url : null,
      // Both of these were unqualified booleans that were not true of the whole
      // catalog, which is the worst shape for a machine-readable trust claim:
      // a consumer reads `true` and cannot see the exception.
      //
      // testedBeforeEveryDeploy: the two catalog sweeps exclude the metered
      // slugs by design (CI holds no third-party keys and must not spend
      // upstream), so the honest answer names the exemption and its size.
      // A few non-metered routes sit behind an upstream that refuses CI's
      // runners; the lenient sweep still calls them and fails only on our own
      // errors, so the sentence is scoped to what the sweeps enforce. The
      // metered count is derived from src/metered-slugs.js over this catalog.
      testedBeforeEveryDeploy: (() => {
        const ms = catalog ? countMeteredSkip(catalog, SKILL_PACKS) : null;
        return `every non-metered route is called with its own documented example before each deploy and an error from our own code blocks the release; the metered routes (third-party keys, real upstream spend${ms ? `; ${ms.metered} of ${ms.total} priced routes here` : ""}) are exempt, the daily paid canary buys a sample of them and an offline probe checks the report inputs`;
      })(),
      // The interval of the observer that keeps it: the Cloudflare cron runs
      // every 5 minutes (workers/status-probe/wrangler.toml). The GitHub
      // schedule asks for 15 and is delivered far less often, so 15 was the
      // request, not the cadence.
      productionHeartbeatMinutes: 5,
      productionHeartbeat: "an outside cron on separate infrastructure probes every 5 minutes; a second, scheduled observer adds its own observations at irregular intervals; per-component observation counts are at /api/status",
      // deterministic: true was false for the /v1 gateway tiers, every report
      // product, and the image, speech, transcription, embedding and
      // AI-answer tools. The string says which is which.
      deterministic: "most tools are pure deterministic code with no model in their path; the /v1 gateway tiers, the report products and the image, speech, transcription, embedding and AI-answer tools are model-backed and marked modelBacked in the catalog",
      // A sentence, not an absolute: on x402 settlement runs after the handler
      // and only completes for an under-400 response, so an error cancels
      // payment in the middleware itself. A Tempo push payment is final before
      // the call, so its failure is booked as owed instead.
      failedCalls: `not charged on x402: settlement runs after the handler and only for an under-400 response; a Tempo transfer sent before the call is final, and a failed call it paid for is recorded as a refund owed to that wallet. ${SETTLE_FIRST_SENTENCE}`.trim(),
      details: `${baseUrl}/api/reliability`,
    },
  };
  // The pre-deploy test run and the outside heartbeat are facts about the
  // hosted service's own pipeline and observers. A server run by someone else
  // has neither unless its operator builds them, so it does not claim them.
  if (!isHostedService(baseUrl)) {
    delete manifest.trust.testedBeforeEveryDeploy;
    delete manifest.trust.productionHeartbeatMinutes;
    delete manifest.trust.productionHeartbeat;
  }
  return manifest;
}

/**
 * Structured reliability / trust report served at /api/reliability. Every claim
 * an agent might want before depending on this seller, each paired with a URL to
 * verify it independently. Liveness facts come from the live stats object; the
 * guarantees are operational facts about how the service is built and watched.
 */
/**
 * The settlement block of the manifest: which networks have a settlement
 * facilitator, in role words. The input maps network -> the label of the
 * facilitator tried first (from the boot /supported probes); the labels are
 * configuration (a vendor, or the hostname of a facilitator this deployment
 * runs) and never leave the process. Empty until the probe has run.
 */
export function settlementFacilitatorsPublic(firstTriedByNetwork) {
  const networks = Object.keys(firstTriedByNetwork || {}).filter(Boolean).sort();
  if (!networks.length) return {};
  // `facilitator` is the field a discovery reader looks for by that name.
  // Facilitators are chosen per network, so the field is the per-network form
  // and never an address: the role word per network that settlementFacilitators
  // carries, and one note. No label, hostname, address or count is written here.
  return {
    facilitator: {
      selection: "per-network",
      byNetwork: Object.fromEntries(networks.map((n) => [n, "primary"])),
      note: "Settlement facilitators are set per network and are not named here. To pay over x402, a buyer pays the address in the 402 and needs no facilitator address.",
    },
    settlementFacilitators: {
      note: "each network settles at its primary facilitator, chosen from the live /supported probes at boot; a network's other configured candidates are fallbacks",
      count: networks.length,
      byNetwork: Object.fromEntries(networks.map((n) => [n, "primary"])),
    },
  };
}

export function reliabilityReport({ baseUrl, network, wallet, stats, observedStatus = null, meteredSkip = null }) {
  // Exact count of priced routes the catalog sweeps skip as metered, derived
  // from src/metered-slugs.js (the list the sweeps read) over the live catalog.
  const skipped = meteredSkip && Number.isFinite(meteredSkip.metered) && Number.isFinite(meteredSkip.total)
    ? `${meteredSkip.metered} of this server's ${meteredSkip.total} priced routes`
    : null;
  const explorer = network === "base-sepolia" ? "https://sepolia.basescan.org" : "https://basescan.org";
  const hosted = isHostedService(baseUrl);
  const report = {
    service: serviceName(),
    // Serving BY the app only proves this node answered. The honest word is
    // what the OUTSIDE observers measured, so this mirrors /api/status's
    // `overall` rather than asserting a second opinion: the two surfaces
    // disagreed in the same minute ("degraded" here, "operational" there) and
    // a partner polling either one was wrong half the time (found by an
    // outside reviewer, 2026-08-28). Falls back to "serving" - never to
    // "operational" - when the observation store cannot be read.
    status: observedStatus || "serving",
    statusMeasuredFrom: `${baseUrl}/api/status`,
    asOf: new Date().toISOString(),
    servingSince: stats.servingSince,
    processUptimeSeconds: stats.processUptimeSeconds,
    toolCallsServed: stats.toolCallsServed,
    onchain: {
      revenueProof: wallet ? `${explorer}/address/${wallet}#tokentxns` : null,
      note: "Settled revenue is verifiable on-chain - that is the trustless source of truth, not any counter here.",
    },
    guarantees: [
      {
        // Was "Every tool". It is not every tool: CI deliberately skips the
        // metered routes because exercising them spends real money upstream on
        // every run. The count is derived (meteredSkip over the live catalog,
        // from src/metered-slugs.js, the list both sweeps read), never typed:
        // a typed "20 of 528" here went stale as the metered set grew.
        claim: `Every tool CI can run without a third-party key is called with its own documented example, and an error from our own code blocks the release. The metered tools (search, the model gateway, the reports and other keyed or upstream-billed tools${skipped ? `: ${skipped}` : ""}) are skipped so a CI run never spends upstream; the daily paid canary buys a sample of them and an offline probe checks the report inputs.`,
        verify: `${baseUrl}/openapi.json`,
        evidence: `${REPO}/actions/workflows/deploy.yml`,
        [HOSTED_ONLY]: true,
      },
      {
        // Sharpened rather than corrected: the substance held but the
        // attribution did not. "A production heartbeat" is really TWO
        // independent observers on separate infrastructure (a GitHub schedule
        // and a Cloudflare cron), which is the part actually worth claiming,
        // and the measured rate is better than the number we advertised.
        // Measured over 24h at the time of writing: 378 observations for
        // health/catalog/MCP/paywall/rails (~3.8 min apart). The proof-of-work
        // paid path was then observed by the GitHub heartbeat alone; since
        // 2026-09-28 the Cloudflare cron walks it too, with a probe-only
        // challenge (src/pow.js), so the claim names both and quotes that
        // cadence as a schedule, not as a measurement. The two walk different
        // challenges, which is why /status judges paid-call per observer
        // (stateFromSources in src/status-store.js) and the claim says so.
        claim: "Two independent observers outside production (a scheduled CI job and an outside cron, on separate infrastructure) probe the live instance - health, catalog, MCP, the 402 paywall, rails and the proof-of-work paid path - and file a public issue on failure. The outside cron runs every 5 minutes and the scheduled CI job adds its own runs; the paid path is walked end to end by both observers, the CI job on the challenge a buyer is issued and the outside cron on a low-difficulty probe challenge every 5 minutes, and a failure either records stands until that same observer sees the path work again. Per-component uptime and observation counts are published at /api/status.",
        verify: `${baseUrl}/health`,
        evidence: `${REPO}/issues?q=label%3Aheartbeat`,
        [HOSTED_ONLY]: true,
      },
      {
        claim: "A daily paid canary buys real calls through every on-chain payment rail against production to prove each paid path settles end to end.",
        verify: `${baseUrl}/status`,
        evidence: wallet ? `${explorer}/address/${wallet}#tokentxns` : null,
        [HOSTED_ONLY]: true,
      },
      {
        claim: "No language model writes the answer of a utility tool: a pure-computation tool returns the same output for the same input, and a live-data tool returns its source's current reading. The /v1 gateway, the report products and the media tools are model-backed and priced as such, and a judgment model can choose among candidates on the router.",
        verify: `${baseUrl}/openapi.json`,
      },
      {
        claim: `Non-custodial on the payment rails: an agent signs with its own key and settlement goes wallet to wallet, so no customer key or crypto balance is ever held. One path is NOT non-custodial and is named as such: ${creditsPrepaymentPhrase()}. A card report is charged at checkout and refunded to the card automatically if generation fails.`,
        verify: `${baseUrl}/llms.txt`,
      },
      {
        claim: "Hardened: connect-time SSRF guard on every URL tool (DNS-rebind safe), signed single-use slug-scoped proof-of-work, per-IP rate limits, and security headers.",
        verify: `${REPO}/wiki/Security-Model`,
      },
    ],
    endpoints: {
      health: `${baseUrl}/health`,
      stats: `${baseUrl}/api/stats`,
      // Availability history measured by an observer OUTSIDE this server, so a
      // buyer deciding whether to depend on us can check uptime without taking
      // our word for it. `status` is the JSON; `statusPage` is the human view.
      status: `${baseUrl}/api/status`,
      statusPage: `${baseUrl}/status`,
      openapi: `${baseUrl}/openapi.json`,
      manifest: `${baseUrl}/.well-known/x402`,
      // Per tool: success rate and p50/p95 latency over a stated window, with
      // the sample each stands on (src/tool-reliability.js), while that table
      // is published.
      ...(toolReliabilityEnabled() ? { toolReliability: `${baseUrl}${TOOL_RELIABILITY_PATH}` } : {}),
      refundTerms: `${baseUrl}/.well-known/agent402-refund-terms.json`,
    },
    incidents: `${REPO}/issues?q=label%3Aheartbeat`,
  };
  // The pre-deploy run, the outside observers and the daily paid canary watch
  // the hosted service. A server run by someone else does not claim them, and
  // its incidents are not the hosted repository's issues.
  if (!hosted) {
    report.guarantees = report.guarantees.filter((g) => !g[HOSTED_ONLY]);
    delete report.incidents;
    report.operator = operatorIdentity(baseUrl).sentence;
  }
  return report;
}
