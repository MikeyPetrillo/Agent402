// Server-rendered technical guides — the prose layer for organic search.
// Machine surfaces (llms.txt, OpenAPI) serve agents; these serve the humans
// googling "x402 example" or "AI agent payments" before their agents do.
import { bundledDocsShown, isHostedService } from "./operator-identity.js";
import { getWalletMarkdown } from "./get-a-wallet.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { usdToBaseUnits } from "./base-units.js";
import { siteOrgRef } from "./site-org.js";
import { GUIDE_SITE_NAME, GUIDE_EXPLAINERS, guideText } from "./ask402-links.js";
import { REPO_URL, repoUrl } from "./repo-link.js";
import { networkFloorUsd, ROBINHOOD_CAIP2 } from "./network-floors.js";
// The renderer and its heading ids (GitHub-style slugs, so the dev shortlinks
// such as /claude -> /guides/agent-hosts#claude-code can deep-link a section)
// are configured in one place, shared with the markdown-to-html tool.
import { marked, headingId } from "./tools/markdown-render.js";
export { headingId };
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, wrapCodeBlocks, HOME_CRUMB } from "./ledger-chrome.js";
import { fitTitle, firstFit } from "./seo-meta.js";
import { GUIDE_INTEGRATIONS, integrationBySlug } from "./integration-pages.js";
import { RAILS_CHAINS_ANCHOR, resolveRailCountTokens, chainDisplayName } from "./rails.js";
// The guides are written once, at import, so the chain count is a token the
// serving path resolves from the live offer (resolveGuideTokens, guidesIndex).
const RAILS_COUNT_TOKEN = "{{railsCountPhrase}}";
const RAILS_COUNT_MD_TOKEN = `[${RAILS_COUNT_TOKEN}](${RAILS_CHAINS_ANCHOR})`;
import { routerPayChains } from "./tools/route-execute.js";
import { TIERS, METERED_MAX_QUOTE_USD, EMBEDDINGS_PRICE, METERED_MAX_INPUT_CHARS_CEILING } from "./tools/llm-gateway-kit.js";
import { routingProofSentence, routerChoiceSentence } from "./routing-proof.js";
import { mppEvmDiscoveryRails } from "./mpp-shim.js";
import { mppOfferGateSentenceIfOffered } from "./mpp-offers.js";
import { mppSessionsConfigured, mppSessionConfig, MPP_SESSIONS_GUIDE_SLUG } from "./mpp-sessions.js";
import { AD_GUIDE } from "./ad-guide.js";
import { onrampOffered, BUY_USDC_GUIDE_SLUG, BUY_USDC_LINE, BUY_USDC_EXPIRES_SECONDS } from "./onramp-offer.js";
import { ONRAMP_SESSION_PATH } from "./onramp-session.js";
import { FLAGSHIP_SLUGS, FLAGSHIP_MCP_NAMES } from "./mcp-flagship.js";
import { creditsSalesEnabled, creditsPrepaymentPhrase, creditsPayPhrase, creditsPayShort, creditsConnectorOn, CREDITS_CONNECTOR_PATH } from "./credits-sales.js";
import { TYPICAL_PRICE_RANGE } from "./typical-price-range.js";
import { meteredRoutesInline, meteredFromPrice, meteredQuoteSentence, meteredTimeoutSentence, meteredDefaultModel, flatTiersLine, meteredCurl } from "./metered-lead.js";
// The buying-at-volume guide quotes each limit from the code that enforces it.
import { unpaidQuoteBudgetPerHour, METERED_UNPAID_QUOTES_PER_MIN, METERED_UNPAID_QUOTES_PER_HOUR, PAID_CLIENT_QUOTE_MULTIPLIER, PAID_CLIENT_METERED_QUOTES_PER_MIN, PAID_CLIENT_METERED_QUOTES_PER_HOUR } from "./unpaid-quote-budget.js";
import { PAID_QUOTE_TRUST_MINUTES, METERED_QUOTE_CREDITS_PER_CALL } from "./paid-quote-trust.js";
import { MAX_FAILS as SETTLE_BREAKER_MAX_FAILS, UNKNOWN_MAX_FAILS as SETTLE_BREAKER_UNKNOWN_MAX, WINDOW_MS as SETTLE_BREAKER_WINDOW_MS, HARD_MAX_FAILS as SETTLE_BREAKER_HARD_MAX } from "./gateway-settle-breaker.js";
import { ASYNC_JOBS_PER_CLIENT } from "./async-jobs.js";
import { BUYING_AT_VOLUME_PATH } from "./volume-guide-path.js";
import { MCP_REQ_WORDS, MCP_REFUSED_PAY_WORDS } from "./mcp-request-limits.js";
import * as inflightCover from "./inflight-cover.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";
import { IDEM_MAX_BODY_LABEL, KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE, keyedReplayShort, KEYED_REPLAY_RULES_LABEL, KEYED_REPLAY_RULES_PATH, KEPT_ANSWER_HEADER, KEPT_ANSWER_SENTENCE } from "./idempotency-limits.js";
import { LATE_SETTLE_EXCEPTION, UNCONFIRMED_RECEIPT_EXCEPTION } from "./front-door.js";
import { AGENT402_MCP_VERSION, afterVersionChangeCommands } from "./mcp-flagship.js";
import { connectorWires } from "./connector-pay.js";
import { OCR_LARGE_PIXELS } from "./tools/ocr-kit.js";
import { asyncProfileOf } from "./slow-routes.js";
import { needsAsyncOrWait } from "./slow-sync-window.js";
import { COMPOSITE_GUARD_LIMITS, isLongRunningSlug } from "./composite-spend-guard.js";
import { UNPAID_BODY_MAX_BYTES, UNPAID_LIMITS as LARGE_BODY_UNPAID } from "./large-body-gate.js";
// The report and media routes' per-buyer guard, read from the module that
// enforces it (its env overrides included).
const COMPOSITE_GUARD = COMPOSITE_GUARD_LIMITS;
/** A failure share in prose: 0.5 reads "half", so the guide says "more than half"
 *  from the limit itself (other shares read as a percentage). */
export function failShareWords(share) {
  const words = { 0.25: "a quarter", 0.5: "half", 0.75: "three quarters" };
  return words[share] ?? `${Math.round(share * 100)} percent`;
}
// The large-body gate's unpaid limiter (server.js "large-body-unpaid") reads the
// same export; it is keyed on the client address alone and has no paid-address raise.
const LARGE_BODY_UNPAID_PER_MIN = LARGE_BODY_UNPAID.PER_MIN;
// The in-flight coverage check's figures (src/inflight-cover.js): calls at
// once for a wallet whose balance cannot be read, and how old a kept balance
// read may be (GOOD_READ_MAX_MS there when the module exports it).
const COVER_UNREAD_MAX = inflightCover.inflightCoverStatus().unreadMax;
const COVER_UNREAD_PAID_MAX = inflightCover.inflightCoverStatus().unreadPaidMax;
const COVER_GOOD_READ_MINUTES = Math.round((Number(inflightCover.GOOD_READ_MAX_MS) || 15 * 60_000) / 60_000);
// How far apart a wallet's balance reads are.
const COVER_READ_GAP_SECONDS = Math.round((Number(inflightCover.inflightCoverStatus().readGapMs) || 10_000) / 1000);
// The longest such an admission takes when a settlement lands during its read.
const COVER_SETTLED_READ_SECONDS = (Number(inflightCover.ADMIT_SETTLED_READ_MAX_MS) || 3_500) / 1000;
const LARGE_BODY_UNPAID_PER_HOUR = LARGE_BODY_UNPAID.PER_HOUR;
// The content-pipeline guide reads the speech and transcription caps from their kits.
import { TTS_TIERS, VOICES as TTS_VOICES, FORMATS as TTS_FORMATS, LITE_FORMATS as TTS_LITE_FORMATS } from "./tools/tts-kit.js";
import { STT_TIERS, MAX_AUDIO_BYTES as STT_MAX_AUDIO_BYTES, sttLongEnabled } from "./tools/stt-kit.js";
import { articleDates } from "./page-dates.js";
import { fromPriceLabel } from "./quoted-from.js";
import { receiptsServed, RECEIPT_HEADER, RECEIPT_KEYS_PATH, RECEIPT_VERIFY_PATH, RECEIPT_TYP, RECEIPT_SSE_COMMENT, RECEIPT_URL_HEADER, RECEIPT_FETCH_PATH } from "./receipt-signing.js";
import { postQuantumKeys } from "./receipt-post-quantum.js";
// The reliability guide quotes the reputation record's window, thresholds and paths from the module that computes it.
import { LEVEL_BANDS as REPUTATION_LEVEL_BANDS, WINDOW_DAYS as REPUTATION_WINDOW_DAYS, MIN_SAMPLES as REPUTATION_MIN_SAMPLES, RESPONSIVE_MS as REPUTATION_RESPONSIVE_MS, PRICE_MATCH_TOLERANCE, RECHECK_PATH as REPUTATION_RECHECK_PATH } from "./seller-reputation.js";
import { gatewayProductSentence } from "./gateway-product-copy.js";
import { mppOffered } from "./site-org.js";
import { isComputePayable, powCostPhrase, POW_DIFFICULTY } from "./pow.js";
const REPUTATION_PRICE_TOLERANCE_PCT = PRICE_MATCH_TOLERANCE * 100;
const REPUTATION_MIN_PAYWALL = REPUTATION_MIN_SAMPLES.paywallUptime;
const REPUTATION_MIN_DELIVERY = REPUTATION_MIN_SAMPLES.delivery;
const REPUTATION_HIGH_AT = REPUTATION_LEVEL_BANDS.high;
const REPUTATION_MEDIUM_AT = REPUTATION_LEVEL_BANDS.medium;
/** Where the buying-at-volume guide lives (the metered quote limiter's 429 links it). */
export { BUYING_AT_VOLUME_PATH };

/** Guides published under an earlier slug: old slug -> current slug (served as a 301). */
export const MOVED_GUIDES = Object.freeze({ "why-twelve-chains": "why-many-chains" });
// Whether prepaid credits are sold now. Copy that tells a reader to buy a pack
// is only true while they are; read once at module load, like the env it reads.
const CREDITS_ON = creditsSalesEnabled();
// What a credits key does on a tool the free tier serves (src/credits.js debits
// a call that carries the key), said after a paid example in the barcode guide.
const KEY_ON_A_FREE_TOOL = "Leave the credits key out of a call to a free tool: a call that carries the key is paid at its list price.";

// Prices in guide prose are never typed: a guide writes {{price:<slug>}} (the
// list price), {{from:<slug>}} (for a route quoted per request, the least a
// served request pays: src/quoted-from.js fromPriceLabel, never a list price
// that is a floor no request reaches), {{amount:<slug>}} (the same price in
// USDC atomic units, as an
// x402 v2 accepts entry carries it) or {{routerTiers}} (the route-execute tier
// table), and guidePage() resolves them against the live catalog. An unknown
// slug throws, so a retired tool fails the page test instead of shipping a
// stale figure. Without a catalog (offline renders) the tokens point at
// /api/pricing.
const priceUsd = (p) => Number(String(p ?? "").replace(/[^0-9.]/g, ""));
const fmtUsd = (n) => `$${n.toFixed(n < 0.01 ? 3 : 2)}`;
/** The long-running routes among `slugs`, as "`a`, `b` and `c`". */
export function evmOnlyStagesText(slugs) {
  const longOnes = slugs.filter((s) => isLongRunningSlug(s)).map((s) => `\`${s}\``);
  if (!longOnes.length) throw new Error(`guide token {{evmOnly:${slugs.join(",")}}} names no long-running route`);
  return longOnes.length === 1 ? longOnes[0] : `${longOnes.slice(0, -1).join(", ")} and ${longOnes[longOnes.length - 1]}`;
}
// Every content-pipeline stage, in the order of its stage table.
export const PIPELINE_STAGE_SLUGS = ["answer", "research", "v1-chat-metered", "tts-lite", "tts", "tts-hd", "v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro", "transcribe", "transcribe-pro", "srt-convert", "skill-subtitle-pipeline", "dub", "media-info", "audio-convert", "audio-normalize"];
const PIPELINE_TOKEN = `{{evmOnly:${PIPELINE_STAGE_SLUGS.join(",")}}}`;
function resolveGuideTokens(text, catalog) {
  const bySlug = catalog ? new Map(Object.values(catalog).filter((d) => d && d.slug).map((d) => [d.slug, d])) : null;
  const def = (slug) => {
    const d = bySlug.get(slug);
    if (!d) throw new Error(`guide token names "${slug}", which is not in the catalog`);
    return d;
  };
  return resolveRailCountTokens(String(text))
    .replace(/\{\{price:([a-z0-9-]+)\}\}/g, (_, slug) => (bySlug ? def(slug).price : "(price on /api/pricing)"))
    .replace(/\{\{from:([a-z0-9-]+)\}\}/g, (_, slug) => (bySlug ? fromPriceLabel(def(slug)) : "(price on /api/pricing)"))
    .replace(/\{\{amount:([a-z0-9-]+)\}\}/g, (_, slug) => (bySlug ? String(usdToBaseUnits(priceUsd(def(slug).price), 6)) : "<amount>"))
    // {{jobs:<slug>[,<slug>]}}: whether a route runs as a job, read from the
    // async profile the catalog carries (src/slow-routes.js) and the slow-sync
    // window (SLOW_SYNC_WINDOW_SECONDS): "yes, required" when a paid call
    // without Prefer: respond-async (or a long enough Prefer: wait) is refused,
    // "on request" when the route takes the header, "no" otherwise. The slugs
    // on one row must agree.
    .replace(/\{\{jobs:([a-z0-9,-]+)\}\}/g, (_, list) => {
      const answers = [...new Set(list.split(",").map((slug) => {
        const profile = asyncProfileOf(bySlug ? def(slug) : { slug });
        return !profile ? "no" : needsAsyncOrWait(profile) ? "yes, required" : "on request";
      }))];
      if (answers.length !== 1) throw new Error(`guide token {{jobs:${list}}} names routes that run differently`);
      return answers[0];
    })
    // {{evmOnly:<slug>,...}}: of the routes named, the long-running ones
    // (isLongRunningSlug), which take x402 exact on EVM chains only, as a
    // code-formatted list. A list with none of them is an error.
    .replace(/\{\{evmOnly:([a-z0-9,-]+)\}\}/g, (_, list) => evmOnlyStagesText(list.split(",")))
    // {{mppOfferGate}}: which clients get the x402 offer alone and how they
    // get the MPP challenges back (src/mpp-offer-gate.js), as a sentence led
    // by a space; nothing when the gate is off or no MPP challenge is sent.
    .replace(/\{\{mppOfferGate\}\}/g, () => { const s = mppOfferGateSentenceIfOffered(); return s ? ` ${s}` : ""; })
    .replace(/\{\{routerTiers\}\}/g, () => {
      if (!bySlug) return "The tiers and their prices are listed at [/api/pricing](https://agent402.tools/api/pricing).";
      const rows = [...bySlug.values()]
        .filter((d) => /^route-execute(-|$)/.test(d.slug) && Number.isFinite(d.underlyingMaxUsd))
        .sort((a, b) => priceUsd(a.price) - priceUsd(b.price));
      return "| Route | Price | Covers tools listed up to |\n| --- | --- | --- |\n" +
        rows.map((d) => `| \`${d.route}\` | ${fmtUsd(priceUsd(d.price))} | ${fmtUsd(d.underlyingMaxUsd)} |`).join("\n");
    })
    .replace(/\{\{mcpRunActions\}\}/g, () => {
      // The flagship actions the connector lists: a flagship is listed only
      // when its slug is in the catalog, so the guide names the same set.
      const slugs = bySlug ? FLAGSHIP_SLUGS.filter((slug) => bySlug.has(slug)) : FLAGSHIP_SLUGS.filter((slug) => !slug.startsWith("decide"));
      return slugs.map((slug) => "`" + FLAGSHIP_MCP_NAMES[slug] + "`").join(", ");
    })
    // A wallet-only tool is paid on the connector over the wires this boot
    // mounts (src/connector-pay.js): x402 on every boot with a paywall, MPP
    // while its gates are on.
    .replace(/\{\{connectorPaidAnswer\}\}/g, () => {
      const w = connectorWires();
      if (w.x402 && w.mpp) return "answer with their payment offer instead of a result (an x402 PaymentRequired beside the MPP challenges): an MCP client that pays x402 or MPP settles it in the same call";
      if (w.x402) return "answer with their x402 payment offer instead of a result: an MCP client that pays x402 settles it in the same call";
      if (w.mpp) return "answer with their MPP payment challenge instead of a result: an MCP client that pays MPP settles it in the same call";
      return "answer with payment setup instead of a result";
    })
    // {{receiptClause}}: the signed-receipt sentences, led by a space, only
    // while this boot signs receipts (receiptsServed); nothing otherwise.
    .replace(/\{\{receiptClause\}\}/g, () => receiptsServed() ? ` A settled 200 also carries \`${RECEIPT_HEADER}\`: a receipt this server signs (EdDSA over Ed25519) over the method, path, request and answer digests, the price, rail, network, payer, address paid and settlement. The public keys are at [${RECEIPT_KEYS_PATH}](${RECEIPT_KEYS_PATH}), and \`POST ${RECEIPT_VERIFY_PATH}\` checks a receipt against them for free.` : "")
    // {{powTools}}: how many catalog tools take a proof-of-work solution
    // (isComputePayable), as the subject of a sentence; without a catalog,
    // the tools in words.
    .replace(/\{\{powTools\}\}/g, () => {
      if (!bySlug) return "The pure-CPU tools";
      const n = [...bySlug.values()].filter((d) => isComputePayable(d)).length;
      return n ? `${n} pure-CPU tool${n === 1 ? "" : "s"}` : "The pure-CPU tools";
    })
    .replace(/\{\{routingProof\}\}/g, () => routingProofSentence())
    .replace(/\{\{routerChoice\}\}/g, () => routerChoiceSentence())
    // The router's other chains, read from route-execute (its fixed map plus
    // the EVM chains SOR_EVM_CHAINS lists), so the guide names every one.
    .replace(/\{\{routerOtherLegs\}\}/g, () => {
      const names = routerPayChains().filter((c) => c !== "base").map((c) => `**${chainDisplayName(c)}**${c === "tempo" ? " (MPP)" : ""}`);
      return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
    })
    .replace(/\{\{mppEvmRails\}\}/g, () => {
      const names = mppEvmDiscoveryRails().map((r) => r.name);
      return names.length ? `(${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]} on this instance; [/.well-known/x402](/.well-known/x402) lists them)` : "(listed in [/.well-known/x402](/.well-known/x402) when MPP is on)";
    });
}
// Derived at module load from the live tier table so the guide can never say a
// price the gateway does not charge (the first version typed these).
const FLAT_TIER_ROWS = Object.entries(TIERS)
  .filter(([slug, t]) => slug.startsWith("v1-chat") && !t.stealth && !t.lockedModel && !t.metered)
  .map(([slug, t]) => ({ slug, label: slug === "v1-chat" ? "base" : slug.replace("v1-chat-", "") + (t.router ? (slug.endsWith("grounded") ? " (web search on every call)" : " (routed)") : ""), path: t.route.split(" ")[1].replace("/chat/completions", ""), price: t.price < 0.01 ? t.price.toFixed(3) : t.price.toFixed(2), maxTokens: t.maxTokens }));
const FLAT_TIER_TABLE = "| tier | baseUrl path | per call | max output tokens |\n|---|---|---|---|\n" + FLAT_TIER_ROWS.map((r) => `| ${r.label} | \`${r.path}\` | $${r.price} | ${r.maxTokens} |`).join("\n");

// One written line a guide, for the /guides index (a card shows it instead of
// the long description). Kept here, apart from the entries, so a new index
// line does not re-date a guide page whose own text did not change.
const GUIDE_LINES = {
  "x402-in-5-minutes": "A working x402 example: read a 402 quote, pay it from your own wallet, get the result.",
  "pay-for-an-api-without-signing-up": "Pay per request from the agent's own wallet, with no account and no API key.",
  "proof-of-work-free-tier": "Pure-CPU tools free with no signup or wallet: solve a small sha256 puzzle per request.",
  "verify-signed-receipts": "What a signed receipt says and how to verify it, offline or free.",
  "x402-seller-reliability": "What each reputation metric means and how the router uses it.",
  "charge-ai-crawlers": "People browse free; AI crawlers pay per request or solve a proof-of-work.",
  "usdc-model-gateway": "Third-party models on the OpenAI-compatible wire format, paid per call in USDC.",
  [BUY_USDC_GUIDE_SLUG]: "A one-time link to buy USDC on Coinbase for the wallet your agent pays from.",
  "x402-vs-mpp": "What each protocol is, where they differ on the wire, and when the choice matters.",
  "buying-at-volume": "Limits, retries that pay once, spend caps and the errors to handle.",
  "content-pipeline": "Research, script, speech, images, subtitles and dubbing, one paid call a stage.",
  "durable-memory-for-agents": "Wallet-keyed memory across sessions: writes, cross-wallet grants, audit logs and semantic recall.",
  "sec-filings-api-for-ai-agents": "Filings, XBRL financials and insider trades from EDGAR.",
  "crypto-price-api-for-ai-agents": "Checked coin and token prices, up to 25 a request.",
  "web-scraping-api-for-ai-agents": "Pages and PDFs as markdown, and whole-site crawls.",
  "headless-browser-api-for-llm-agents": "Render, screenshot and click through pages in a real browser.",
  "web-search-api-with-citations-for-ai": "A cited answer from a live web search, or the ranked results.",
  "barcode-decoding-api-for-ai-agents": "Decode a barcode or QR code from an image, free or per call.",
  // This line names the card: printed only while credits are on sale (the card shows the description otherwise).
  ...(CREDITS_ON ? { "tools-for-ai-agents-no-api-key": "Free tools with no key, and the paid ones by card or wallet." } : {}),
  "one-api-for-search-screenshots-pdf-ocr": "One key, with each price.",
  "add-paid-tools-to-mcp-client": "agent402-mcp from npm, paid per call under your caps.",
  "sell-your-api-over-x402": "Put a per-call USDC paywall in front of any HTTP endpoint and get discovered by agents.",
  "agent-to-agent-payments": "How one agent pays another's endpoint: the 402, the signed header, settlement and the receipt.",
  "x402-payments-toolkit": "Read quotes, balances and gas, build authorizations and verify settlement, without touching funds.",
  "usdg-payments-robinhood-chain": "Chain parameters, buyer code and on-chain verification for USDG.",
  "create-agent-wallet": "Generate the key locally, rehearse on Base Sepolia, then fund the wallet.",
  "smart-order-router": "Describe a task, pay once, and the router buys the result from a proven seller.",
  "x402-and-mpp": "One server answers x402 and MPP from the same routes; tempo settles on its own path.",
  "why-many-chains": "Why Agent402 settles on more chains than Base, chain by chain.",
  "x402-facilitators": "A facilitator's three endpoints, settlement timing, fallbacks, and running your own.",
  "self-host-x402-server": "Boot it free, take payment to your own wallet, add your own tool.",
  "pay-with-coinbase-agentic-wallet": "The exact commands and the spend caps to set.",
  "coinbase-business-get-paid-by-agents": "Price your API in USDC with agent402-tollbooth, settled into a Coinbase Business account.",
  "agent-hosts": "Models through an OpenAI-compatible base URL, tools through MCP, per host.",
  "openclaw-model-provider": CREDITS_ON ? "One config block points OpenClaw at the gateway, paid with a prepaid credits key or per call from a wallet." : "One config block points OpenClaw at the gateway, paid per call in USDC from a wallet over x402.",
};

// The buyer-question guides (SEC filings, crypto prices, web scraping, paid
// tools in an MCP client) share their "how to pay" list, their SDK snippet and
// their MCP call, each read from the switches that sell a rail, so no guide
// offers a way to pay this server does not take. A guide's `faq` renders as
// its last section and as FAQPage JSON-LD from the same strings (guidePage).
function buyerPayWaysMd({ cardFirst = false } = {}) {
  const card = CREDITS_ON ? `
- **By card, no crypto needed.** Buy [prepaid credits](/credits) by ${creditsPayPhrase({ noCrypto: true })} and send the key as \`Authorization: Bearer a402_...\`. Each paid call is debited at its list price only when it succeeds. Routes that buy from an outside seller, and wallet-scoped routes such as memory, take a wallet.` : "";
  return `${cardFirst && card ? `${card.slice(1)}
` : ""}- **From a wallet, over x402.** The wallet holds ${RAILS_COUNT_MD_TOKEN} and signs the price the 402 names. Paying from a wallet needs no account and no API key.${mppOffered() ? `
- **Over MPP.** The same 402 carries MPP \`WWW-Authenticate: Payment\` challenges, so an MPP client pays it instead.` : ""}${cardFirst ? "" : card}

On x402, a call that answers an error is not charged. ${SETTLE_FIRST_SENTENCE} [How to pay, rail by rail](/how-to-pay).`;
}
function buyerSdkMd(slug, input, name) {
  return `\`\`\`js
import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // maxPerCallUsd below is the cap
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);
const a = new Agent402({ fetch: payFetch, x402Client: client, maxPerCallUsd: 0.05 });

const ${name} = await a.call("${slug}", ${input});
\`\`\`

[agent402-client](/integrations/client) refuses any quote above \`maxPerCallUsd\` before it signs.${CREDITS_ON ? ` With a credits key instead of a wallet: \`new Agent402({ creditsKey: process.env.AGENT402_CREDITS_KEY })\`.` : ""}`;
}
function buyerMcpMd(slug, params) {
  return `With [agent402-mcp](/integrations/mcp) set up and paying (see [add paid tools to your MCP client](/guides/add-paid-tools-to-mcp-client)), the agent runs it with \`catalog.call\`:

\`\`\`json
{ "slug": "${slug}", "params": ${params} }
\`\`\``;
}
/** The no-card answer every buyer-question FAQ shares. */
const buyerCardAnswer = () => CREDITS_ON
  ? `Yes. Prepaid credits are bought by ${creditsPayPhrase({ noCrypto: true })} at agent402.tools/credits, and the credits key pays these routes with no wallet and no crypto.`
  : `Not on this server today: these routes are paid per call from a wallet over x402${mppOffered() ? " or MPP" : ""}.`;
/** The failed-call answer, scoped to the rail it is true on. */
const buyerFailedAnswer = () => `On x402, a call that answers an error is not charged.${CREDITS_ON ? " A credits key is debited only when the call succeeds." : ""}${SETTLE_FIRST_SENTENCE ? ` ${SETTLE_FIRST_SENTENCE}` : ""}`;

const GUIDES = [
  {
    slug: "x402-in-5-minutes",
    metaDescription: "A working x402 example: your agent calls an API, gets an HTTP 402 quote, pays in USDC from its own wallet and gets the result, with no signup or API key.",
    title: "Make your AI agent pay for what it needs: x402 in 5 minutes",
    description:
      `A working example of the x402 payment protocol: your agent calls an API, gets an HTTP 402 quote, pays ${RAILS_COUNT_TOKEN} from its own wallet, and gets the result, with no signup and no API key.`,
    md: `
An autonomous agent cannot sign up for an API key in the middle of a task.
[x402](https://x402.org) lets it pay per request instead, using the HTTP status
code **402 Payment Required**. The snippets below run against
[agent402.tools](https://agent402.tools), an open-source (AGPL-3.0-or-later)
x402 server, so each one runs as written.

## The protocol in one paragraph

Your client calls a paid endpoint and gets a \`402\` quote. It signs a payment
authorization from its own wallet and sends the request again with the payment
attached.
The server settles only when the response succeeds, so a failed x402 call is not charged (a payment that lands late is repaid after on-chain proof).
${SETTLE_FIRST_SENTENCE}
The headers, step
by step: [how x402 works](/learn/x402).${guideText(` The explainer: [What is x402?](${GUIDE_EXPLAINERS.x402}) on ${GUIDE_SITE_NAME}.`)}

## See a quote (free)

\`\`\`bash
curl -i -X POST https://agent402.tools/api/extract \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com"}'
# HTTP/2 402  (the same terms ride base64-encoded in the PAYMENT-REQUIRED header)
# {"x402Version":2,…,"accepts":[{"scheme":"exact","network":"eip155:8453","amount":"{{amount:extract}}",
#   "asset":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","payTo":"0x…",…},…]}
\`\`\`

Each entry in \`accepts\` is one way to pay: a scheme, a network (as a CAIP-2
id), an asset contract and the address paid. \`amount\` is in the asset's
smallest unit: USDC has 6 decimals, so \`{{amount:extract}}\` is {{price:extract}}.

## Pay it (JavaScript)

Fund a wallet with a little ${RAILS_COUNT_MD_TOKEN}. A USDC payment on an EVM chain is
an EIP-3009 authorization the facilitator submits, so the wallet needs no gas
for it. Then:

\`\`\`js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls({ maxAmountPerPayment: "$0.05" }); // refuse any single payment above 5 cents
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch("https://agent402.tools/api/extract", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://example.com/article" }),
});
console.log(await res.json()); // { title, markdown, wordCount, … }
\`\`\`

\`@x402/core\` 2.23 and later apply spend controls before anything is signed:
by default only assets on its default asset list are paid, capped at $1 a
payment. \`setSpendControls\` sets your own ceiling, and a quote above it is
refused in the client.

That one wrapped \`fetch\` now covers 500+ tools, most a flat ${TYPICAL_PRICE_RANGE.text} per call, with premium AI, media and multi-tool packs priced higher.
The catalog is at [/api/pricing](https://agent402.tools/api/pricing).

## Call a model with the same fetch

The model gateway's default route is metered, and the same wrapped \`fetch\`
pays it: ${meteredRoutesInline()}, no key, model-backed, from
${meteredFromPrice()} a call. ${meteredQuoteSentence()}

\`\`\`js
const chat = await payFetch("https://agent402.tools/v1/metered/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "${meteredDefaultModel()}", max_tokens: 200,
    messages: [{ role: "user", content: "Summarize x402 in one line" }] }),
});
console.log((await chat.json()).choices[0].message.content);
\`\`\`

${flatTiersLine()}

## No gas per call: pay from a Circle Gateway deposit

Where a 402 on Arc or Base also carries a \`GatewayWalletBatched\` accept, a
buyer with a USDC deposit in Circle Gateway signs each call against it;
[agent402-client](https://www.npmjs.com/package/agent402-client) 0.8.20 and
later pays it ([wiki: Circle Gateway](${REPO_URL}/wiki/Circle-Gateway)). Circle Gateway, Arc and USDC are trademarks of
Circle Internet Group, Inc. and/or its affiliates; Agent402 is not affiliated
with or endorsed by Circle.

## No wallet? Pay with CPU

The pure-CPU tools also accept **proof-of-work**: a sub-second sha256
puzzle solved by the caller, no money involved (each one is marked
\`computePayable: true\` at [/api/pricing](https://agent402.tools/api/pricing)):

\`\`\`js
import { createHash } from "node:crypto";
const lz = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
const c = await (await fetch("https://agent402.tools/api/pow/challenge?slug=hash")).json();
let n = 0;
while (lz(createHash("sha256").update(c.challenge + ":" + n).digest()) < c.difficulty) n++;
const res = await fetch("https://agent402.tools/api/hash", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Pow-Solution": c.token + ":" + n },
  body: JSON.stringify({ text: "hello world" }),
});
\`\`\`

Or skip all of this: paste \`https://agent402.tools/mcp\` into Claude as a
custom connector and the free tier just works, or run
\`npx -y agent402-mcp@${AGENT402_MCP_VERSION}\` with an \`AGENT_KEY\` for the full catalog with spend
caps enforced before any payment is signed.

## Recap

1. Call the route and read the \`402\`: \`accepts\` lists the scheme, network, asset, address and \`amount\`.
2. Sign with a client that enforces your own spend ceiling.
3. Send the request again with the payment; the server settles on a successful answer.

## Check it yourself

The server is [open source](${REPO_URL}) and settled calls land
at a [public wallet](https://agent402.tools/api/stats).
`,
  },
  {
    slug: "pay-for-an-api-without-signing-up",
    metaDescription: "How to let your AI agent pay for API calls per request, with no API key: it pays from its own wallet over x402 or MPP, and the 402 names the price.",
    title: "How can an AI agent pay for an API without signing up?",
    seoTitle: "Let your AI agent pay for API calls, no API key",
    description:
      "Pay per request from the agent's own wallet over x402 or MPP, with no account and no API key: the 402 names the price, the wallet signs, and the answer comes back with its receipt. Pure-CPU tools are free through proof-of-work.",
    md: () => `
Your agent can pay per request from its own wallet, over ${mppOffered() ? "x402 or MPP" : "x402"}, with no
account and no API key. {{powTools}} run free when the agent solves a short
proof-of-work puzzle instead of paying. Agent402 serves 500+ tools this way,
plus a [model gateway](/guides/usdc-model-gateway) on the OpenAI-compatible
wire format (model-backed), and every price is in the 402 before anything is
paid.

## What the agent needs

- **A wallet** holding a little ${RAILS_COUNT_MD_TOKEN}. The wallet is the identity:
  there is nothing to register.
- **A client that pays a 402**: [agent402-client](/integrations/client), the
  open \`@x402/fetch\` wrapper, an MPP client, or an MCP client pointed at the
  hosted connector.
- **No wallet yet?** The pure-CPU tools take a proof-of-work solution instead
  of money, so the agent can start before it holds a cent.

## One paid call, four steps

1. **Call.** The agent sends the request with no payment. The route answers
   \`402 Payment Required\` with the price, the address it pays, and the chains
   and assets it takes${mppOffered() ? `. The same 402 carries an x402 offer (the
   \`PAYMENT-REQUIRED\` header) and MPP \`WWW-Authenticate: Payment\`
   challenges, so a client pays whichever it speaks.{{mppOfferGate}}` : `, as an x402 offer in the
   \`PAYMENT-REQUIRED\` header.`}
2. **Sign.** The wallet signs an authorization for exactly that amount${mppOffered() ? ": an x402 payment, or an MPP credential." : "."}
3. **Send again.** The same request goes back with the payment attached. The
   server checks it, runs the call and settles the payment.
4. **Read the receipt.** A settled answer carries \`PAYMENT-RESPONSE\` with
   the settlement transaction.{{receiptClause}} [How to check a receipt](/guides/verify-signed-receipts).

An x402 payment settles only after a successful answer, so an x402 call that answers an error is not charged.
${SETTLE_FIRST_SENTENCE}

## See a price (free)

\`\`\`bash
curl -i -X POST https://agent402.tools/api/extract \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com"}'
# HTTP/2 402: the price, payTo, network and asset
\`\`\`

This route costs {{price:extract}} a call, and the 402 says so before anything
is signed. The \`amount\` in each offer is in the asset's smallest unit: USDC
has 6 decimals, so \`{{amount:extract}}\` is {{price:extract}}.

## Pay it from code

\`\`\`js
import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // the cap below replaces the library default
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);
const a = new Agent402({ fetch: payFetch, x402Client: client, maxPerCallUsd: 0.05 });

const page = await a.call("extract", { url: "https://example.com/article" });
\`\`\`

[agent402-client](/integrations/client) refuses any quote above
\`maxPerCallUsd\` before it signs. With no wallet, the same client runs the
free tools and solves the puzzle on its own:

\`\`\`js
import { Agent402 } from "agent402-client";
const free = new Agent402();
const out = await free.call("hash", { text: "hello", algo: "sha256" });
\`\`\`

## From an MCP client

Payment also works inside MCP. Add \`https://agent402.tools/mcp\` as a remote
MCP server: the free tools answer straight away, and the paid ones {{connectorPaidAnswer}}.

## Before the agent pays

- **Find the tool:** \`GET /api/find?q=<task>\` answers the route, its input
  schema and its price, free.
- **Read the price:** the 402 names the amount, asset and network before
  anything is signed.
- **Cap the spend:** the client refuses any quote above \`maxPerCallUsd\`
  before it signs.${receiptsServed() ? `
- **Keep the receipt:** a signed receipt lets the agent, or anyone it reports
  to, check later what was paid for.` : ""}
- **Check the seller:** [how to tell an x402 seller is reliable](/guides/x402-seller-reliability).
- **Pick a wire:** [x402 vs MPP: use both](/guides/x402-vs-mpp).
`,
  },
  {
    slug: "proof-of-work-free-tier",
    metaDescription: "Agent402's pure-CPU tools run free with no signup, key or wallet: the caller solves a small sha256 puzzle per request instead of paying.",
    title: "The proof-of-work free tier",
    seoTitle: "Proof-of-work free tier: no signup, no API key",
    description:
      "The pure-CPU tools run free with no signup, no API key and no wallet: the caller solves a small sha256 puzzle per request instead of paying.",
    md: () => `
{{powTools}} on Agent402 run on the server's own CPU: no outside API call, no
network I/O, just computation, such as JSON formatting, hashing, regex
matching, unit conversion and text analysis. Each one has a free tier with no
signup: instead of paying, the caller solves a small computational challenge.
It is the Hashcash idea, applied to API access.

## How it works

1. **Ask.** The client sends the request without payment. The server answers
   \`402 Payment Required\`, and an \`X-Pow-Challenge\` header names
   \`GET /api/pow/challenge?slug=<tool>\`, the route the client fetches its
   challenge from.
2. **Solve.** The client finds a nonce that, hashed together with the
   challenge, gives a sha256 digest with the required number of leading zero
   bits. At the current difficulty of ${POW_DIFFICULTY} bits that is ${powCostPhrase()}.
3. **Submit.** The client sends the original request again with the solution
   in an \`X-Pow-Solution: <token>:<nonce>\` header. The server checks it at
   once and serves the result.

Each solution is single-use and scoped to one tool: it works once, and only
for the tool it was issued for. That stops replays and stops one solution
being spent across tools.

\`\`\`js
import { createHash } from "node:crypto";

// Count the leading zero bits of a digest.
const lz = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };

const c = await (await fetch("https://agent402.tools/api/pow/challenge?slug=hash")).json();
let n = 0;
while (lz(createHash("sha256").update(c.challenge + ":" + n).digest()) < c.difficulty) n++;

const res = await fetch("https://agent402.tools/api/hash", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Pow-Solution": c.token + ":" + n },
  body: JSON.stringify({ text: "hello world" }),
});
console.log(await res.json());
\`\`\`

## Why proof-of-work?

The point of paying per request over x402 is that the caller never signs up,
so the free tier needs no registration and no API key either. Proof-of-work
gives three things:

- **A cost for every call.** Every call spends real CPU and the free tier is
  rate limited per caller, so bulk use stays bounded even though the tools
  are free.
- **No identity.** The caller needs no account, email or key. It computes the
  answer and sends it.
- **The same cost for everyone.** Every caller does the same expected amount
  of work, whoever it is.

## Solving it anywhere

The challenge is plain sha256, so any runtime can solve it: Web Crypto in a
browser, \`node:crypto\` in Node, \`hashlib\` in Python. A client library can
hide the whole loop, detecting the 402, solving and retrying on its own.
[agent402-client](/integrations/client) does this in Node:

\`\`\`js
import { Agent402 } from "agent402-client";
const free = new Agent402();
const out = await free.call("hash", { text: "hello", algo: "sha256" });
\`\`\`

## Which tools are free?

Only tools that run on the server's own CPU, with no outside network request,
key or model call, take proof-of-work, because for those the caller's work is
a fair price for the server's work. Tools that call outside services (web
search, page rendering, geocoding) spend real money upstream and take payment.
The free list is an allowlist, so a new tool starts paid-only until it is
added on purpose. Each eligible tool is marked \`computePayable: true\` in
[/api/pricing](https://agent402.tools/api/pricing), and
[/api/pow](https://agent402.tools/api/pow) lists them. ${CREDITS_ON ? `To pay for the rest, buy [prepaid credits](/credits) by card, or
[pay from a wallet without signing up](/guides/pay-for-an-api-without-signing-up).` : `To pay for the rest:
[pay for an API without signing up](/guides/pay-for-an-api-without-signing-up).`}
`,
  },
  {
    slug: "verify-signed-receipts",
    metaDescription: "How an AI agent checks it got what it paid for: a signed receipt over the request, the answer bytes, the price and the settlement, verified with one free call.",
    title: "How an agent checks it got what it paid for: signed receipts",
    seoTitle: "Check a paid call with a signed receipt",
    description:
      "A signed receipt over the request, the answer's digest, the price, the rail and the settlement: what it says, where it arrives and how to verify it.",
    md: () => `
${receiptsServed()
  ? `Every settled paid answer this server sends carries a receipt it signs: a
compact JWS (EdDSA over Ed25519) whose record names the request, a digest of
the exact answer bytes, the price, the rail, the network, the payer and the
settlement. Your agent checks it against the published key, offline or with
one free call, and keeps it as proof of what it bought.`
  : `Agent402 signs a receipt for each settled paid answer when its operator
sets a signing key. This instance does not sign receipts now, so its answers
carry the settlement header alone; the format and the checks below are what a
signing instance serves.`}

## Where the receipt arrives

- **A whole answer:** the \`${RECEIPT_HEADER}\` response header.
- **A server-sent event stream:** a final comment line,
  \`: ${RECEIPT_SSE_COMMENT} <receipt>\`, after the last byte. Event-stream
  parsers skip comments, so a client that reads only events is unaffected.
- **Any stream, with \`TE: trailers\` on HTTP/1.1:** an \`${RECEIPT_HEADER}\`
  trailer.
- **Any other stream:** the head names \`${RECEIPT_URL_HEADER}\`, and
  \`GET ${RECEIPT_FETCH_PATH}/<key>\` returns the receipt once the answer
  finished. The key is a random token only that head names.

A 4xx or 5xx answer, a payment that did not settle, and a free or trial answer
carry no receipt.

## What it says

The receipt is \`<header>.<record>.<signature>\`, each part base64url. The
header names the key (\`kid\`) and the type \`${RECEIPT_TYP}\`. The record:

| Field | Meaning |
| --- | --- |
| \`method\`, \`path\`, \`slug\` | the call that was paid for |
| \`requestSha256\` | sha256 of \`"<METHOD> <path>[?<query>]\\n"\` followed by the JSON request body (\`-\` when there is none) |
| \`responseSha256\` | sha256 of the answer bytes, before any content encoding |
| \`priceUsd\` | the price paid |
| \`rail\`, \`network\` | how it was paid: x402, MPP, a credits key or a card |
| \`payer\`, \`settlement\` | who paid, and the settlement reference (an on-chain transaction for a wallet payment) |
| \`payTo\` | the address a wallet payment paid; absent for a card, a credits key or bitcoin over Lightning, and on receipts signed before the field was added |
| \`iat\`, \`id\`, \`replay\` | when it was signed, its id, and whether the answer was a replay of an earlier paid one |

## Check it with one free call

Send the receipt to \`POST ${RECEIPT_VERIFY_PATH}\`, with the answer and the
request if you want those checked too:

\`\`\`bash
curl -s -X POST https://agent402.tools${RECEIPT_VERIFY_PATH} \\
  -H 'Content-Type: application/json' \\
  -d '{"receipt":"<the Agent402-Receipt value>","body":"<the answer text>",
       "request":{"method":"POST","path":"/api/hash","body":{"text":"hi"}}}'
# {"valid":true,"reason":null,"kid":"…","checks":{"signature":true,"keyValidAtIssue":true,"response":true,"request":true},"record":{…}}
\`\`\`

\`body\` and \`request\` are optional: without them the check covers the
signature and the key's validity on the day it was signed. With them it also
proves the answer you hold is the one that was paid for. A failed check names
its reason (\`bad_signature\`, \`unknown_kid\`, \`response_mismatch\`,
\`request_mismatch\` and the rest).

## Check it offline

The zero-dependency package \`agent402-receipt-verify\` pins the public keys
once and checks each receipt against the answer you saved:

\`\`\`bash
npx agent402-receipt-verify pin
npx agent402-receipt-verify check "<receipt>" --keys agent402-receipt-keys.json --body answer.json
\`\`\`

Or in your own code: the public keys are at
[${RECEIPT_KEYS_PATH}](${RECEIPT_KEYS_PATH}). Fetch them once and check every
receipt locally:

\`\`\`js
import { createPublicKey, verify, createHash } from "node:crypto";

const [head, body, sig] = receipt.split(".");
const { kid } = JSON.parse(Buffer.from(head, "base64url"));
const record = JSON.parse(Buffer.from(body, "base64url"));
const doc = await (await fetch("https://agent402.tools${RECEIPT_KEYS_PATH}")).json();
const key = doc.keys.find((k) => k.kid === kid);
const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" });
const signed = verify(null, Buffer.from(\`\${head}.\${body}\`), pub, Buffer.from(sig, "base64url"));
const sameAnswer = createHash("sha256").update(answerBytes).digest("hex") === record.responseSha256;
\`\`\`

Also check that \`record.iat\` falls inside the key's \`validFrom\` and
\`validUntil\`. An earlier key stays published after a rotation, so an old
receipt still verifies.
${receiptsServed() && postQuantumKeys().signer ? `
## A second, post-quantum signature

This server also signs each receipt it keeps with ML-DSA-65 (FIPS 204), beside
the Ed25519 signature: a receipt paid from an EVM wallet (x402, or MPP on an
EVM chain or Tempo), and every receipt a streamed answer's head points to. It
rides in no header. \`POST ${RECEIPT_VERIFY_PATH}\` returns it as
\`postQuantum.signature\` with its own check, and
\`GET ${RECEIPT_FETCH_PATH}/<key>\` as \`postQuantumSignature\`. It is a
compact JWS with a detached payload, \`<header>..<signature>\`, over
\`<header>.<the receipt's middle part>\`; its public key is the
\`postQuantum\` block of [${RECEIPT_KEYS_PATH}](${RECEIPT_KEYS_PATH}). The
receipt itself and its \`valid\` verdict are the same with or without it.
` : ""}
## When a paid call fails

An x402 payment settles only after a successful answer, so an x402 call that answers an error is not charged and carries no receipt.
${SETTLE_FIRST_SENTENCE}
A charge that is not matched by a delivered answer is recorded as owed and
repaid after the payment is proven on chain; \`GET /api/refunds?tx=<transaction>\`
reads its status for an EVM transaction.
`,
  },
  {
    slug: "x402-seller-reliability",
    metaDescription: "Before an agent pays an x402 seller: a reputation record measured from a crawl and from paid calls, never from payment counts, plus the router's verdict.",
    title: "How to tell an x402 seller is reliable before your agent pays",
    seoTitle: "Is an x402 seller reliable? Check before paying",
    description:
      "A reputation record for any indexed x402 seller, measured by this server from its own crawl and its own paid calls, never from payment or buyer counts: what each metric means, how to read it, and how the router uses the same evidence.",
    md: `
Ask before you pay: \`GET /api/reputation?seller=<host>\` answers a record of
what this server measured about that seller over a rolling
${REPUTATION_WINDOW_DAYS}-day window. It is free, and it reads no payment
count, buyer count or settlement total, so nobody can buy a better score by
paying themselves.

\`\`\`bash
curl -s "https://agent402.tools/api/reputation?seller=seller.example"
\`\`\`

## Where the evidence comes from

Two sources, both this server's own observations of the seller:

1. **The seller index's crawl.** Whether the seller's own documents answered,
   whether its paid route answered an unpaid request with a 402 and how long
   that took, and whether the price in that 402 matches the price its
   documents list.
2. **The router's own paid calls.** When the [router](/guides/smart-order-router)
   buys from the seller for a buyer: did the purchase settle and answer, or
   did the seller take the payment and fail. Calls made for this server's own
   probes, canaries and wallets are left out.

## The metrics

| Metric | What it measures |
| --- | --- |
| \`manifestUptime\` | the share of crawls where the seller's documents answered with routes |
| \`paywallUptime\` | the share of unpaid probes of its paid route that answered 402 |
| \`responsiveness\` | the share of those probes answered within ${REPUTATION_RESPONSIVE_MS} ms, beside the median |
| \`priceMatchesListing\` | the share of routes whose live 402 asks the price the documents list (within ${REPUTATION_PRICE_TOLERANCE_PCT}%) |
| \`delivery\` | the share of the router's paid calls that answered 200 after taking the payment |

Each metric reads one word. It is \`high\` at a score of
${REPUTATION_HIGH_AT} or more, \`medium\` at ${REPUTATION_MEDIUM_AT} or more and
\`low\` under that, and \`not-enough-data\` until its sample reaches the
metric's minimum (for example ${REPUTATION_MIN_PAYWALL} probes for
\`paywallUptime\` and ${REPUTATION_MIN_DELIVERY} paid calls for
\`delivery\`). The record's \`verdict\` is the same word for the overall
measure, and each metric names when it was last measured. A day on which this
server's own crawl failed broadly is left out and named under
\`measurementIssue\`. The free answer carries no score: beside each word it says how many
readings the metric holds and how many it needs (\`readings\`,
\`readingsNeeded\`, \`moreNeeded\` and a sentence in \`state\`), with no count
for \`delivery\`. The paid [\`seller-reputation\`](/tools/seller-reputation) tool
(\`GET /api/seller-reputation\`) returns the scores, sample sizes, methods,
per-route outcomes and day-by-day history behind each word.

## Read it before paying

- **\`not-enough-data\`** means unmeasured, not unreliable. Pay small first, or
  let the router decide.
- **A \`low\` delivery word** is the strongest signal: that seller has taken
  payments and failed to answer.
- **A \`low\` price word** means the 402 asks something other than the
  listing: read the 402 before signing, and keep a per-call cap in your client.

A seller sends \`POST ${REPUTATION_RECHECK_PATH}?seller=<host>\`
to ask for a fresh measurement of its own record.

## Let the router use it for you

\`GET /api/index?seller=<host>\` adds the router's verdict for that seller on
each chain it can pay on: whether it will buy from the seller now, and the
reason when it will not. {{routerChoice}} Send the task to
\`POST /api/route/execute\` and the router picks, probes the seller's live
402 and checks its price before any money moves.

## This server's own record

The reputation record scores other sellers. For this server,
[/api/reliability](/api/reliability) pairs each claim with a URL to check it,
and [/status](/status) is measured from outside production.
`,
  },
  {
    slug: "charge-ai-crawlers",
    metaDescription: "Charge AI crawlers per request instead of blocking them: an open-source gate in front of any site, humans free, crawlers pay in USDC or with proof-of-work.",
    title: "Charge AI crawlers to read your site instead of blocking them",
    seoTitle: "Charge AI crawlers per request",
    description:
      "agent402-tollbooth is an open-source pay-per-crawl gate for any host: people browse free, AI crawlers get a 402 and pay per request in USDC over x402 or MPP, or solve a proof-of-work. Your wallet, no signup, no CDN required.",
    md: `
Put [agent402-tollbooth](/tollbooth) in front of your site and AI crawlers pay
per request instead of being blocked: people browse free, a crawler gets
\`402 Payment Required\` and pays in USDC over x402 or MPP, or spends a little
CPU on a proof-of-work puzzle. It is open source (MIT), runs on any host, and
pays straight to your own wallet, with no account, no signup and no CDN
required.

## Run it in front of any site

The reverse proxy needs no change to the site behind it:

\`\`\`bash
TOLLBOOTH_UPSTREAM=https://your-site.example \\
TOLLBOOTH_PAYTO=0xYourWallet \\
npx agent402-tollbooth          # listens on :4021; people pass free, crawlers pay
\`\`\`

## Or as middleware

\`\`\`js
import express from "express";
import { createTollbooth } from "agent402-tollbooth";

const app = express();
// price: what one request costs a crawler, in USD (your number)
app.use(createTollbooth({ price: process.env.CRAWL_PRICE, payTo: "0xYourWallet" }));
\`\`\`

The same gate runs on edge runtimes built on the Web Crypto and Fetch APIs
(\`agent402-tollbooth/edge\`), and the package ships ready deploy templates.

## Who pays

- **Default:** requests whose User-Agent matches a known AI training crawler or
  AI search indexer pay. An assistant opening a page because a person asked, and
  classic search indexers, stay free, so search indexing is unchanged.
- **Strict:** anything that is not a real browser page load pays.
- **All:** every client pays or solves the puzzle, so disguising a crawler
  gains nothing.
- **Adaptive:** the puzzle gets harder as load climbs, so a high-volume
  scraper pays more CPU per request.

Not ready to charge? Run it in observe mode first: every request is classified
and counted, and the dashboard shows what it would have charged, with no 402
sent.

## What the crawler sees

One 402 carrying both payment wires and the puzzle: an x402 \`accepts\` entry
with your price and wallet, MPP challenges where you turn MPP on, and a
\`proofOfWork\` challenge. A crawler with no wallet solves the puzzle and
retries with \`X-Pow-Solution\`; a solution is single-use and bound to that
URL.

## Next

- [The tollbooth page](/tollbooth) and the [package README](${repoUrl("tree/main/tollbooth")}).
- [Sell your API over x402](/guides/sell-your-api-over-x402), for an API
  rather than a site.
- [x402 vs MPP: use both](/guides/x402-vs-mpp).
`,
  },
  {
    slug: "usdc-model-gateway",
    // While credits are on sale the description names both ways to pay; the page's second paragraph shows the key.
    metaDescription: CREDITS_ON
      ? "An OpenAI-compatible LLM gateway with pay-per-request pricing: each call is priced before it runs and paid with prepaid credits or from a wallet."
      : "An OpenAI-compatible model API paid per call in USDC from a wallet: no account, no API key, the price quoted in the 402 before the call runs.",
    title: "A model API on the OpenAI-compatible wire format, paid per call in USDC",
    seoTitle: "OpenAI-compatible model API paid in USDC",
    description:
      "Point an agent at a model gateway on the OpenAI-compatible wire format and pay each call in USDC from its own wallet over x402 or MPP: no account and no API key, with the price quoted in the 402 before anything runs. The answers come from third-party models.",
    md: () => `
The Agent402 model gateway speaks the OpenAI-compatible wire format and takes
payment per call: an agent pays in USDC from its own wallet over ${mppOffered() ? "x402 or MPP" : "x402"},
with no account and no API key. It is model-backed: third-party models write
the answers.
${CREDITS_ON ? `
A prepaid credits key, bought by ${creditsPayShort()}, pays the same routes: send it as \`Authorization: Bearer a402_...\` in place of a wallet payment.
` : ""}
${gatewayProductSentence({ receipts: receiptsServed() })}

## The metered routes

${meteredRoutesInline()}, from ${meteredFromPrice()} a call. ${meteredQuoteSentence()}

\`\`\`bash
${meteredCurl("https://agent402.tools")}
\`\`\`

## Pay it from code

\`\`\`js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // keep your own ceiling in code instead
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

const r = await payFetch("https://agent402.tools/v1/metered/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "${meteredDefaultModel()}", max_tokens: 200,
    messages: [{ role: "user", content: "One sentence on paying per call." }] }),
});
console.log((await r.json()).choices[0].message.content);
\`\`\`

Any client that takes a custom \`fetch\` can be handed \`payFetch\` the same
way, so code written against the wire format keeps its shape.

## Flat prices instead

${flatTiersLine()}

## Next

- [Pay for an API without signing up](/guides/pay-for-an-api-without-signing-up).
- [Check a paid call with its receipt](/guides/verify-signed-receipts).
- [Every agent host, with config blocks](/guides/agent-hosts).
`,
  },
  {
    slug: MPP_SESSIONS_GUIDE_SLUG,
    // Listed, linked and served only while this server takes session
    // payments (TEMPO_SESSION_OPERATOR_KEY and what it needs: src/mpp-sessions.js).
    shown: () => mppSessionsConfigured(),
    metaDescription: "MPP sessions on Tempo: one deposit, then a signed voucher per call. How to open, pay, top up and close, the limits, and when a call is counted.",
    title: "MPP sessions: one deposit, many calls",
    description:
      "Pay many calls from one deposit: open a payment channel on Tempo, send a signed voucher per call, top up or close when you choose. How each step works, the limits, and when a call is counted.",
    md: () => {
      const cfg = mppSessionConfig();
      const usd = (n) => `$${Number(n).toFixed(2)}`;
      return `
An MPP session is the \`session\` intent of the Machine Payments Protocol on
Tempo (method \`tempo\`, intent \`session\`). Instead of one payment per call,
your client locks a deposit in a payment channel whose payee is this server,
then pays each call with a signed voucher: a cumulative total, never a
transaction. This server checks the voucher, counts the call's price against
it, and collects what was spent on chain in aggregate. A stock MPP session
client (\`mppx\`) pays it as is.

## Where it is offered

On the tools that take it, a 402 carries a \`tempo\` \`session\` challenge,
last in \`WWW-Authenticate\`, after every other offer. It is not offered on
wallet-identity routes, routes whose effect outlives the answer, routes that
buy from an outside seller, and metered, model-backed or long-running
routes. Where a session cannot carry a call, the 402 still lists every other
way to pay. \`/api/pricing\` and \`/.well-known/x402\` describe the session
offer (\`mppSessions\`) while it is served, and \`/openapi-full.json\` lists it on
each operation that takes it.

## Open, pay, top up, close

1. **Open.** Request the tool, read the session challenge in the 402, and
   answer it with an \`open\` credential: the channel's opening transaction
   with your deposit (the challenge suggests one) and the first voucher. That
   first request is also the first call.
2. **Pay each call.** Every later call carries a \`voucher\` credential: a
   signature over a cumulative amount above the last one you sent. No
   transaction, no wait for a block.
3. **Top up.** A \`topUp\` credential adds to the deposit of an open
   channel. A top-up, an open with no request body, and a close run no
   tool: they are answered \`204\`.
4. **Close.** A \`close\` credential settles the final amount and returns the
   rest of the deposit. If you request a close on chain yourself instead,
   this server answers it with its own close inside the channel's grace
   period.

## When a call is counted

- When this server accepts your voucher it holds the call's price against
  the channel, and it writes the acceptance down before the tool runs.
- The hold is kept only when the call answers \`200\`. Any other answer gives
  the amount back to the channel, once.
- If the acceptance happened but its acknowledgement was lost, the answer is
  \`503\`, no tool runs, and the amount goes back to the channel; a call left
  undecided by a restart goes back on the next sweep.
- If your client disconnects before the first byte of the answer, the same
  rule as every other rail decides it.
- A voucher sent twice buys once, and an \`Idempotency-Key\` already served
  on the channel for the same route and body is answered \`409\` before
  anything is held.

Nothing moves on chain per call: settlement submits the largest accepted
voucher at or below what was spent, on a schedule and whenever a channel
holds half its limit unsettled.

## Limits

| limit | value |
|---|---|
| unsettled spend per channel | ${usd(cfg.channelMaxUsd)} |
| unsettled spend per wallet | ${usd(cfg.payerMaxUsd)} |
| open channels per wallet | ${cfg.payerMaxChannels} |
| suggested deposit | ${usd(cfg.suggestedDepositUsd)} or ten calls, whichever is more |

A route priced above the per-channel limit does not take sessions. When a
limit is reached, the session challenge is left out of that 402 (with the
reason and a \`Retry-After\`) and every other offer stays, so that call is
paid another way or retried after a settlement lands.

## Your statement

\`GET /api/mpp/session/{channelId}\` answers a channel's totals as this
server holds them: deposit, authorized, spent, settled on chain, unsettled
and the call count. Totals only: no call list and no payer.

## Signed offers

Signed offers (\`/.well-known/agent402-offer-jwks.json\`) cover the x402
accepts of a 402 only. An MPP challenge, the session challenge included, is
bound by its own HMAC id per challenge and is not part of the signed offer.
`;
    },
  },
  {
    slug: "buy-usdc",
    // BUY_USDC_GUIDE_SLUG (src/onramp-offer.js), written out so the page is
    // dated by its own text (scripts/gen-page-dates.js entrySpans). Listed,
    // linked and served only while the Onramp link route is on (the three
    // CDP_ONRAMP_* settings).
    shown: () => onrampOffered(),
    metaDescription: "Short on USDC? Get a one-time link to buy it on Coinbase for the wallet your agent pays from, then pay on the same rails as before.",
    title: "Buy USDC for the wallet your agent pays from",
    description:
      "Short on USDC? Get a one-time link to buy it on Coinbase for the wallet your agent pays from: how to ask for one, where it is offered, and what is sent.",
    md: (baseUrl = "") => `
${BUY_USDC_LINE}

A paid call here is paid from a wallet, over the rails its 402 lists. When
that wallet holds too little USDC on Base or Solana, this server makes a
one-time link to Coinbase's own page to buy USDC for that one address. The
link only funds the wallet: once the USDC arrives, you pay as before, on the
same rails.

## Ask for a link

A link is made only for a wallet that proves it holds the address, with the
same kind of signed message a wallet sign-in uses. First, name the wallet:

\`\`\`bash
curl -X POST ${baseUrl}${ONRAMP_SESSION_PATH} \\
  -H 'Content-Type: application/json' \\
  -d '{"address":"0xYourWalletAddress","network":"base"}'
\`\`\`

The answer (401) carries \`challenge.message\`: a sign-in message for this
site that names your address, a one-time nonce and an expiry
${BUY_USDC_EXPIRES_SECONDS / 60} minutes ahead. Sign it with that wallet,
unchanged (EIP-191 \`personal_sign\` on Base; an Ed25519 signature of its
UTF-8 bytes, in base58, on Solana), then send it back:

\`\`\`bash
curl -X POST ${baseUrl}${ONRAMP_SESSION_PATH} \\
  -H 'Content-Type: application/json' \\
  -d '{"address":"0xYourWalletAddress","network":"base","message":"<challenge.message>","signature":"0x..."}'
\`\`\`

The answer carries \`onrampUrl\`. Open it in a browser tab: Coinbase's page
does not run inside a frame or an app's embedded web view. For a Solana
wallet, send its address with \`"network":"solana"\`.

- Each challenge works once and expires in ${BUY_USDC_EXPIRES_SECONDS / 60} minutes; a link is made only for the address that signed it.
- The link works once and expires in ${BUY_USDC_EXPIRES_SECONDS / 60} minutes, so ask for one only when someone will open it.
- The request is JSON, is not served to pages on other sites, and is limited per caller.
- The npm server (\`agent402-mcp\`) signs the challenge with its own wallet for you.

## Where it is offered

- A paid call refused because the paying wallet holds too little on Base or
  Solana: the 402 carries \`nextStep.buyUsdc\`, this same request filled in
  for that wallet and network.
- The npm server (\`agent402-mcp\`): when a payment from its own wallet is
  refused for funds, its answer carries \`fundWallet.onrampUrl\`.
- \`/api/pricing\` (\`payment.buyUsdc\`), \`/openapi.json\` and the
  connector's \`payment.info\` describe the request.

## On Coinbase's page

Coinbase asks you to sign in to a Coinbase account, or to create one.
Coinbase sells the USDC under its own terms and fees. Whether you can buy,
and how you pay, depend on where you live: Coinbase's page decides that, and
any identity check it asks for. Agent402 is not a party to that purchase and never receives the money.

## What is sent, and what is kept

We send Coinbase the wallet's public address, the network and the asset
(USDC), and nothing else about you. We do not keep the address, the signed
message or the signature: only a one-way digest of the used challenge, until
it expires, so it cannot be used twice. More in our
[privacy notice](/privacy#onramp-session).

## Next

- [How to pay](/how-to-pay): every way to pay a call.
- [Fund a first wallet](/start#fund).
`,
  },
  {
    slug: "x402-vs-mpp",
    metaDescription: "x402 vs MPP for an agent that buys API calls: use both. One 402 carries an x402 offer and MPP challenges, and the client pays whichever it speaks.",
    title: "x402 vs MPP: use both",
    seoTitle: "x402 vs MPP: use both",
    description:
      "One 402 from this server carries an x402 offer and MPP challenges, so an agent pays with whichever protocol its client speaks. What each one is, where they differ on the wire, and when the choice matters.",
    md: () => `
Use both. ${mppOffered() ? `A paid route on this server answers one 402 that carries an x402
offer and MPP challenges side by side, and your client pays whichever it
speaks: the same price, the same answer, the same settlement rule.{{mppOfferGate}}` : `A server that turns MPP on answers one 402 that carries an x402
offer and MPP challenges side by side, and your client pays whichever it
speaks. This instance offers x402 alone now.`}

## The two protocols in one line each

- **[x402](https://x402.org)** puts the terms in a \`PAYMENT-REQUIRED\`
  header (an \`accepts\` list: scheme, network, asset, amount, payTo), and the
  client retries with a signed \`PAYMENT-SIGNATURE\`. On EVM chains the
  payment is a signed USDC transfer authorization the facilitator settles.
- **[MPP](https://paymentauth.org)**, the Machine Payments Protocol, is a
  \`Payment\` HTTP authentication scheme: a \`WWW-Authenticate: Payment\`
  challenge, an \`Authorization: Payment\` credential on retry, and a
  \`Payment-Receipt\` header back.

## What is the same either way

- **The price.** Both offers name the same amount for the same call.
- **The settlement rule.** On this server the MPP \`evm\` method is
  translated into the x402 path, so one component settles every EVM payment:
  the same replay guard, the same payer, the same idempotency.
- **The settle-after rule.** An x402 payment settles only after a successful answer, so an x402 call that answers an error is not charged.
  ${SETTLE_FIRST_SENTENCE}

## Where they differ

| | x402 | MPP |
| --- | --- | --- |
| Challenge | \`PAYMENT-REQUIRED\` header and body | \`WWW-Authenticate: Payment\`, one per method |
| Retry | \`PAYMENT-SIGNATURE\` | \`Authorization: Payment\` |
| Receipt header | \`PAYMENT-RESPONSE\` | \`Payment-Receipt\` |
| Chains here | ${RAILS_COUNT_MD_TOKEN} | the \`evm\` method on the EVM rails {{mppEvmRails}}, and \`tempo\` where the 402 names it |

## When the choice matters

- **Your client already speaks one.** Use it; the other offer is ignored.
- **You want a chain only one of them covers here.** The table above says
  which; \`/.well-known/x402\` lists the live rails.
- **You sell.** Offer both and no buyer has to switch clients:
  [agent402-tollbooth](/tollbooth) and this server answer both on one 402.

The mechanics of how one paywall serves both:
[x402 and MPP on the same paywall](/guides/x402-and-mpp).
`,
  },
  {
    slug: "buying-at-volume",
    stackTables: true, // rows of sentences: stacked on a phone (stackedTable)
    metaDescription: "How to run hundreds or thousands of paid calls in a burst: rate limits and Retry-After, retries that pay once, spend caps and job links.",
    title: "Buying at volume: limits, retries and spend caps for AI agents",
    seoTitle: "Buying at volume from an AI agent",
    description:
      "Run hundreds or thousands of paid calls in a burst: the limits and their Retry-After, retries that pay once, spend caps, job links and the errors to handle.",
    md: `
The limits below are rendered from the code that enforces them.

## Before the burst: read the prices

Every route and its list price is in [/api/pricing](https://agent402.tools/api/pricing)
(free). Each row also names the chains it takes (\`networks\`, null for every
offered chain) and, on a route that runs as a job, its \`async\` block. Read it
before each burst: list prices change, each
on the [changelog](https://agent402.tools/changelog).

\`\`\`bash
curl -s https://agent402.tools/api/pricing \\
  | jq -c '.endpoints[] | select(.slug=="onchain-sql") | {path, price, networks}'
\`\`\`

The 402 is the quote for the request in hand: each \`accepts\` entry carries
the amount in the asset's smallest unit on that chain, with any settlement
premium or price floor of the chain included (\`/api/pricing\` lists them under
\`payment.premiumUsdByNetwork\` and \`payment.minPriceUsdByNetwork\`). On the
metered model routes the quote is computed from the request body, and the paid
retry is priced again from its own body, so send the body you were quoted for.

## Throughput limits

There is no per-wallet rate limit on paid calls, and a paid call to an HTTP
route meets no general request rate limit, nor does a paid tool call on the
hosted connector. Each limit below answers before any payment is taken.

| What is counted | Limit | Answer |
|---|---|---|
| Unpaid price checks (a request with no payment) to priced catalog routes | ${unpaidQuoteBudgetPerHour().toLocaleString("en-US")} an hour per client address; ${(unpaidQuoteBudgetPerHour() * PAID_CLIENT_QUOTE_MULTIPLIER).toLocaleString("en-US")} an hour for the rest of the clock hour once that address settles a payment, and for ${PAID_QUOTE_TRUST_MINUTES} minutes after each paid call | 429, \`Retry-After\` until the hour turns |
| Unpaid quotes on \`/v1/metered\` | ${METERED_UNPAID_QUOTES_PER_MIN} a minute and ${METERED_UNPAID_QUOTES_PER_HOUR.toLocaleString("en-US")} an hour per client address; past that, ${METERED_QUOTE_CREDITS_PER_CALL} more for each paid \`/v1/metered\` call from that address, used within ${PAID_QUOTE_TRUST_MINUTES} minutes, up to ${PAID_CLIENT_METERED_QUOTES_PER_MIN} a minute and ${PAID_CLIENT_METERED_QUOTES_PER_HOUR.toLocaleString("en-US")} an hour | 429, \`Retry-After: 60\` |
| Refused payment credentials on \`/v1/metered\` | the same figures, counted once a credential is refused | 429, \`Retry-After: 60\` |
| Refused payments on every priced route (an x402 exact payment on an EVM chain refused for a reason about the payment itself) | ${METERED_UNPAID_QUOTES_PER_MIN} a minute and ${METERED_UNPAID_QUOTES_PER_HOUR.toLocaleString("en-US")} an hour per wallet, and the same per client address for payments the named wallet did not sign. A payment that had expired, was already used or was refused here before counts against the address that sent it, not its wallet. Past the wallet's count, or twice the figure per client address, a signed payment that is live and unused goes on when its wallet's balance covers it. Payments sent at once wait their turn to be checked. A payment that passes gives its place to the next one before its run starts, so a long paid run holds up no other check | 429, \`Retry-After: 60\`; 503, \`Retry-After: 5\` when a check had no turn in time |
| Payments that verified and then failed to settle for a reason about the payment itself (its balance, its signature, or an authorization already used or expired), per wallet and per network | refused on that network at ${SETTLE_BREAKER_MAX_FAILS} in ${Math.round(SETTLE_BREAKER_WINDOW_MS / 60_000)} minutes (${SETTLE_BREAKER_UNKNOWN_MAX} for failures whose cause the settlement did not name, refused in words that blame no one) while they are more than half of the wallet's outcomes there, or at ${SETTLE_BREAKER_HARD_MAX} whatever it settled | 429 naming the network and when it lifts (\`refusedNetwork\`, \`retryAfterSeconds\`, \`retry: "other-network"\`); the same wallet can pay on another network the route offers at once |
| Report and media runs that failed to settle or failed after the run, per buyer | blocked for ${Math.round(COMPOSITE_GUARD.BLOCK_MS / 60_000)} minutes at ${COMPOSITE_GUARD.MAX_FAILS} in ${Math.round(COMPOSITE_GUARD.WINDOW_MS / 60_000)} minutes while they are more than ${failShareWords(COMPOSITE_GUARD.MIN_FAIL_SHARE)} of the buyer's outcomes there, or at ${COMPOSITE_GUARD.HARD_MAX_FAILS} whatever it settled | 429, \`Retry-After\` until the block lifts |
| Unpaid requests with a body over ${Math.round(UNPAID_BODY_MAX_BYTES / 1024)} KB to a route that reads its price from the body | ${LARGE_BODY_UNPAID_PER_MIN} a minute and ${LARGE_BODY_UNPAID_PER_HOUR.toLocaleString("en-US")} an hour per client address, the same once that address has paid | 429, \`Retry-After: 60\` |
| A wallet's paid calls in flight, on every paid route that is not free through proof-of-work, other than the report and media routes | the wallet's balance of the paying token covers every call it has in flight plus the new one, however many: the coverage check sets no other limit on calls at once, and a route's own limit still applies. The balance is read inside about a second, and a call refused while another call from the wallet is settling answers within about a second (either takes up to about ${COVER_SETTLED_READ_SECONDS} seconds when a settlement lands during the read). While it cannot be read, the call is started if the last balance this server read for that wallet in the past ${COVER_GOOD_READ_MINUTES} minutes, less what the wallet's payments have taken and its calls in progress hold since, covers it; otherwise, and for a wallet with no read that recent, the wallet runs up to ${COVER_UNREAD_MAX} calls at once (${COVER_UNREAD_PAID_MAX} with a payment on record) | 429: \`Retry-After: 30\` when the balance read does not cover the call (the seconds left until the wallet is read again, at most ${COVER_READ_GAP_SECONDS}, when it was judged on an earlier call's read); \`Retry-After: 5\` when another call from the wallet is still settling and cover cannot be confirmed yet, and when the balance cannot be read and the kept read or the calls-at-once figure does not admit the call |
| A wallet's paid calls in flight on the report and media routes | the wallet's balance covers every call in flight plus the new one, with the balance read given a few seconds; while it cannot be read, ${COVER_UNREAD_MAX} calls at once per wallet | 429, \`Retry-After: 30\` |
| Calls paid with a Tempo pull credential in a multisig envelope, before a payment from that account under the same multisig config has settled here (after one has, the account's balance is the only limit, as for any wallet) | ${COVER_UNREAD_MAX} at once per client address, whichever account each names | 429, \`Retry-After: 5\` (\`Retry-After: 30\` on the report and media routes) |
| Jobs per client address | ${ASYNC_JOBS_PER_CLIENT} running at once | 429, \`Retry-After: 30\` |
| Requests to the hosted connector (\`/mcp\`), per client address, or per account for an app signed in to pay from credits | ${MCP_REQ_WORDS}, for every request that is not a paid tool call. A tool call that is paid (from the signed-in account's credits, or by an x402 payment or an MPP credential in the call that is taken) is not counted. A call whose payment is refused is counted on its own, at ${MCP_REFUSED_PAY_WORDS}; past that, a call that carries a payment is refused until the count resets. Calls that carry a payment not yet taken, in progress at once, are held to the room left in that count | 429, \`Retry-After\` until the count resets; 503, \`Retry-After: 5\`, for a call past the ones in progress, which is not counted |

An IPv6 /64 is one address. A request carrying a payment, a credits key or a
proof-of-work solution is never counted as an unpaid price check. On the two
failed-settlement rows a buyer's failures count against that buyer alone. On
the first, a settlement that could not complete on this server's side or the
facilitator's (a timeout or connection error) is never counted against the wallet. A
Tempo sender, a credits key and a buyer keyed by address are each one key
there. The report
and media guard keys a buyer by its signed payer, its verified Tempo sender,
its credits key or, for any other payment, its address. An address has
paid once a final 200 settled on any rail or a credits debit landed. A
payment credential that is refused still counts. \`Retry-After: 60\` on a \`/v1/metered\` 429 is the
minute window.

A tool can also answer a paid call 429 or 503 on its own account: a few set a
cap of their own and name it in the 429, and one whose source is unavailable or busy answers 503 with \`Retry-After\`. Neither is
charged on x402 or credits.${SETTLE_FIRST_SENTENCE ? " Some calls [settle before they run](#retries-without-paying-twice)." : ""}

How to plan a burst around them:

- A stock x402 client makes one unpaid read per call, and only that read is
  counted.
- On a 429 or a 503, wait \`Retry-After\`, then send the call again.
- Keep the paying wallet funded above everything in flight. A wallet whose
  balance is moved out mid-run turns its calls into failed settlements.

## Retries without paying twice

On x402 a response of 400 or above is not settled, so a retry after one costs
nothing extra. ${SETTLE_FIRST_SENTENCE} For a call that may have succeeded (a timeout, a dropped
connection), use the replay rules:

- **Send an \`Idempotency-Key\`.** The same key, route, query and body returns the
  first 200 answer ${KEYED_REPLAY_WHO} (up
  to ${IDEM_MAX_BODY_LABEL}, kept ${Math.round(IDEM_TTL_MS / 60_000)} minutes) with
  \`X-Idempotent-Replay: true\`: the tool does not run again and nothing settles
  again. A copy sent while the first runs gets 409
  \`idempotent_request_in_flight\` with \`Retry-After: 2\` and does not run; the call still running
  decides whether the payment is taken.
- **On an EVM payment the signed payment is the key.** Resend the same request
  and payment header within ${Math.round(IDEM_TTL_MS / 60_000)} minutes
  and the first answer comes back marked \`X-Replayed-Answer: 1\`, with no
  new charge. If the first send carried a key, send it too. A file is
  kept only with a key, as on identity-bound and lasting-effect routes; no stream is.
  ${KEPT_ANSWER_SENTENCE}
  \`${KEPT_ANSWER_HEADER}\` marks such an answer sent without a key, and its replay.
- **On Solana, send the key yourself**, with the same payment header.
- **When you sign again.** ${KEYED_REPLAY_ELSE} Without
  a key, sign again only after a 400 or above.

Each answer says whether it settled:

- No \`PAYMENT-RESPONSE\` header: nothing settled.
- \`PAYMENT-RESPONSE\` whose receipt reads \`success: false\`: settlement was
  refused, nothing moved. ${UNCONFIRMED_RECEIPT_EXCEPTION}
- \`PAYMENT-RESPONSE\` with a status under 400: charged and served.

${LATE_SETTLE_EXCEPTION}

## Long or slow calls: take a job link

Every route whose \`/api/pricing\` row has an \`async\` block runs as a job: the
report products, video and the rest the rows mark. Send the paid call with \`Prefer: respond-async\` and it
answers 202 at once with a \`Location\` job link. Poll \`GET /api/jobs/{id}\`
(free), waiting \`Retry-After\` between polls, until \`status\` is \`completed\` or
\`failed\`; \`state\`, \`stage\`, \`progress\` and \`etaSeconds\` say where it is. A job
is charged by [the same rules](#retries-without-paying-twice) as any other call;
a Tempo transfer sent before the call is repaid after on-chain proof if the run
fails. A row whose block carries \`preferWait\` also takes
\`Prefer: wait=<maxSeconds>\` to wait on the connection, and a paid call there
with neither header is answered 400 before any payment.

agent402-client and agent402-mcp switch to jobs on their own.

## Spend caps in the clients

Every cap below is checked before a payment is signed, so a quote above it is
refused with nothing sent.

**agent402-client.** The caps are constructor options, held in the
instance's memory; give each worker its own instance and share.

\`\`\`js
import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // the caps below replace the library default
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

const a = new Agent402({
  fetch: payFetch,
  x402Client: client,   // the caps are checked on the payment that is signed
  maxPerCallUsd: 0.05,  // refuse any single quote above this
  dailyLimitUsd: 25,    // rolling 24 hours, this instance
  maxPerHostUsd: 10,    // rolling 24 hours, per seller host
});
const out = await a.call("extract", { url: "https://example.com/article" });
\`\`\`

A refused call throws \`SpendingLimitError\` naming the cap, the quote and the
list price. A payment that was sent and answered with an error counts as held
until its authorization can no longer settle.

**agent402-mcp.** The per-call cap is on by default at $5, which covers every
fixed price in the catalog (\`0\` or \`off\` turns it off); the session budget
is opt-in.

\`\`\`bash
npx -y agent402-mcp@${AGENT402_MCP_VERSION} setup   # once: asks for the EVM key (hidden), stores it in the OS keychain
export AGENT402_MAX_PER_CALL=0.10     # USD per call
export AGENT402_BUDGET=20             # USD for the whole session
export AGENT402_NETWORKS=solana       # pay only on these chains
npx -y agent402-mcp@${AGENT402_MCP_VERSION}
\`\`\`

${getWalletMarkdown()}

**agent402-model-provider.** \`maxPerCallUsd\` in the plugin config, or
\`AGENT402_MAX_PER_CALL_USD\`, defaults to $5; \`0\` or \`off\` turns it off.

In both packages a value that is not a USD amount keeps the default ceiling
and is named on stderr.

All three refuse an accept that asks for a signing validity longer than a day,
and refuse to send a payload signed past it.

## Choosing a rail for volume

| Rail | When it settles | When the call fails |
|---|---|---|
| x402 exact on an EVM chain | after the tool answers, only for a response under 400 | not charged; the signed payment is its own replay key, and with an \`Idempotency-Key\` the same wallet may sign again |
| x402 exact on Solana | after the tool answers, only for a response under 400 | not charged; send an \`Idempotency-Key\` for replays |
| x402 exact on Stellar | after the tool answers, only for a response under 400 | not charged |
| x402 exact on Algorand | after the tool answers, only for a response under 400 | not charged |
| x402 exact, Gateway batched (where offered; paid from a Circle Gateway deposit) | settled off chain by Circle Gateway after the tool answers, only for a response under 400 | not charged |
| MPP \`evm\` charge | the same x402 settlement underneath | not charged |
| MPP Tempo pull (a signed transaction the relay broadcasts) | broadcast after the tool answers, only for a response under 400 | not charged |
| MPP Tempo push (a transfer you already sent) | final before the call runs | booked as a refund owed to the paying wallet, repaid after on-chain proof |

${SETTLE_FIRST_SENTENCE}

On Tempo pull, as on the EVM chains, a transfer that lands after a failed
answer is booked as a refund owed and repaid after on-chain proof.

- The report products and other long routes take x402 exact on EVM chains
  only: their run outlives a Solana payment's recent blockhash, an Algorand
  transaction's rounds and a Tempo credential. Tempo is also not offered on the
  identity-bound routes.
- A Solana payment embeds a recent blockhash that lives about 30 seconds, so sign
  each payment right before you send it.
- A Solana payment refused for a missing USDC account or too little USDC
  answers with \`retry: "fund-wallet"\` and a \`Retry-After\`; fund the wallet
  before the next call.
- MPP methods appear in the 402 while this instance offers them;
  [/.well-known/x402](https://agent402.tools/.well-known/x402) lists them.
- On the metered routes, a 402 carrying an \`upto\` accept lets a wallet with a
  one-time Permit2 approval for USDC sign the quote as a ceiling and settle
  actual usage plus the per-request fixed part the quote carries, under it.

## Metered chat at volume

- **Model ids.** \`GET /v1/models\` lists every id; send one verbatim. An id the
  upstream does not list is refused with a 400 before any payment, carrying
  \`suggestions\` (the closest served ids, at most three) and a \`howToCall\`
  retried with the first. A version written with a hyphen (\`v4-1\`) is served
  as the dotted id when that exact id is listed.
- **Input size.** Every model takes ${TIERS["v1-chat-metered"].maxInputChars.toLocaleString("en-US")} input characters,
  and a model with a larger context window takes three characters per window
  token, up to ${METERED_MAX_INPUT_CHARS_CEILING.toLocaleString("en-US")}. \`/v1/models\` publishes each model's
  own figure as \`x402.meteredMaxInputChars\`. A body over it is refused before
  payment with code \`input_too_large\`, \`maxInputChars\`, \`inputChars\`,
  \`hint: "trim-input"\` and \`suggestions\` of models whose window takes it.
- **Every wire.** Both refusals are answered before payment on
  \`/v1/metered/chat/completions\`, \`/v1/metered/messages\`,
  \`/v1/metered/responses\` and \`/v1/metered/gemini\` alike, each in the
  error object its SDK reads.
- **Per-call cap.** A request quoting above $${METERED_MAX_QUOTE_USD} is refused
  with a 400 before any upstream call: lower \`max_tokens\` or the input. On
  x402 it is not charged.
- **Client timeout.** ${meteredTimeoutSentence()}

\`\`\`bash
curl -s https://agent402.tools/v1/models \\
  | jq -c '.data[] | select(.x402.meteredMaxInputChars) | {id, maxInputChars: .x402.meteredMaxInputChars}'
\`\`\`

## Errors to handle

| Status | What it means | What to do |
|---|---|---|
| 400 | the input was refused before the tool ran; the body carries \`expected\`, \`required\`, \`example\` and \`howToCall\` (method, URL and a ready body) | fix the request from \`howToCall\`; not charged on x402 |
| 402 | the quote, or a refused payment; the first-contact 402 body carries the offer, \`howToCall\` and, on a job route, \`async\` | pay, or fund the wallet the refusal names |
| 408 | a request body arrived too slowly while other callers needed its place (\`body-read-too-slow\`); a slow body with room to spare is read to the end, and a body sent at a normal upload speed is never cut this way | resend at a normal upload speed after \`Retry-After\`; nothing ran, and not charged on x402 |
| 409 | the same keyed call is still running | wait \`Retry-After\`, then resend the same key with the same payment header to get its answer |
| 409 with \`error: "answer_not_kept"\` | this call already ran and was charged once, under its key or, when it was sent with no key, under its signed payment, and its answer is not held (a stream, a file that could not be kept, or a kept answer lost before its time ended) | nothing ran and nothing more was charged; when \`refundOwed\` is true a refund of the charge is recorded, and \`hint\` says when it is held for review. To buy the answer again, send a new key or, with no key, a new payment |
| 409 with \`reason: "consumed"\` and no \`charged\` | this signed payment already paid for a call | if the first send carried an \`Idempotency-Key\`, send that same key with this same payment to read the answer; if not, resend it as it was; only then sign a new payment, which is a new charge |
| 422 | the tool cannot serve this input (an image too large to read, a body that is not an image), or a URL you supplied answered with a 4xx (\`attribution: "caller"\`) or refused this server's access (\`attribution: "upstream-access"\`) | read \`error\` and the \`howToCall\` note; not charged on x402 |
| 429 | one of the limits above, or a wallet whose balance does not cover its paid calls in flight (below); the input is fine | wait \`Retry-After\` and retry the same call, or add funds when \`fix\` says so; not charged on x402 |
| 503 | busy or briefly paused; image-ocr reading another image over ${OCR_LARGE_PIXELS / 1e6} megapixels answers \`hint: "large-image-busy"\` | wait \`Retry-After\`, or send a smaller image, which is read at once |
| 502, 503 with \`attribution: "upstream"\` | a source the tool reads answered with a failure (its own status rides in \`upstreamStatus\`) | not your input: retry later or pick another source; not charged on x402 |
| 502, 503, 504 with \`attribution: "ours"\` | our side; \`hint\` is \`"our-deadline"\`, \`"budget-spent"\`, \`"our-egress"\`, \`"our-key"\`, \`"our-allowance"\`, \`"our-pacing"\`, \`"internal"\` or \`"smaller-input"\` (below) | retry the same call, or send a shorter input when the hint says so; not charged on x402 |
| 502, 503 with \`attribution: "unknown"\` and \`hint: "connect-failed"\` | the connection to a source failed before any answer (refused, reset or unreachable), and nothing shows which side failed | retry the same call later; not charged on x402 |
| 504 with \`hint: "source-timeout"\` or \`"source-unreachable"\` | a URL you supplied did not answer within our limit, or could not be connected to (\`attribution: "unknown"\`) | check that the URL is correct and publicly reachable, or retry; not charged on x402 |

A 502 or 504 reaches you as a 503 carrying \`originalStatus\` (502 or 504)
in its JSON body and the \`X-Agent402-Original-Status\` header, and a failed
job records the same 503 in \`error\`: read the rows above by
\`originalStatus\` when it is there.

${SETTLE_FIRST_SENTENCE ? "Some calls [settle before they run](#retries-without-paying-twice): the rows above speak of the rest." : ""}

A 429 for a wallet whose balance does not cover its paid calls in flight
carries \`attribution: "ours"\`, a \`hint\` (\`cover-short\`, \`cover-settling\`,
\`cover-unread\`, \`cover-kept\`, \`cover-beside\`), the matching \`reason\`
(\`cover_short\` and so on) and \`fix\`, and no input schema.

A 502, 503 or 504 with \`attribution: "ours"\` carries a \`hint\`: our time limit
passed (\`our-deadline\` or \`budget-spent\`), our DNS lookup failed
(\`our-egress\`), the source refused our own key (\`our-key\`), our own allowance
or pacing (\`our-allowance\`, \`our-pacing\`), or a defect in our own code
(\`internal\`); \`smaller-input\` means an input this long outlasts the limit.

A loop that honors all of it, shown with plain \`fetch\` (pass your payment
\`fetch\` in its place):

\`\`\`js
const BASE = process.env.AGENT402_URL || "https://agent402.tools";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, body, { pay = fetch, tries = 5 } = {}) {
  // One key for every try: a call already served and paid from this wallet on an
  // EVM chain answers from its stored answer, even though the payment client
  // signs afresh. On other rails each try is its own paid call. This loop retries only answers that are not charged on x402.
  const key = crypto.randomUUID();
  for (let i = 0; i < tries; i++) {
    const res = await pay(BASE + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (![409, 429, 502, 503, 504].includes(res.status)) throw new Error(JSON.stringify(await res.json()));
    const wait = Number(res.headers.get("retry-after")) || 2 ** i;
    await sleep(wait * 1000);
  }
  throw new Error("gave up after " + tries + " tries");
}

console.log(await call("/api/hash", { text: "hello world" }));
\`\`\`

The recovery contract in brief is at [/agents.md](https://agent402.tools/agents.md).
A worked chain of paid calls: [content pipelines](/guides/content-pipeline).
`,
  },
  {
    slug: "content-pipeline",
    metaDescription: "A recipe for podcast, short-video and voiceover pipelines where every stage, from research and script to speech and subtitles, is one paid call.",
    title: "Content pipelines: research, script, voice, images and subtitles from one wallet",
    seoTitle: "A content pipeline for AI agents, paid per call",
    description:
      "A recipe for podcast, short-video and voiceover pipelines: research, script, speech, images, transcripts, subtitles, dubbing and media checks, each stage one paid call from one wallet, no API keys.",
    md: `
A content pipeline turns a topic into a finished piece: find the facts, write
the script, voice it, illustrate it, transcribe it, subtitle it, dub it and
check the files. Here each stage is one call, paid from
one wallet over x402 or MPP, with no API key and no account.

Most stages are model-backed. Subtitle conversion and the media checks are deterministic code.

## The stages

| Stage | Slug | Price | Model-backed | Runs as a job |
|---|---|---|---|---|
| Answer with citations | \`answer\` | {{price:answer}} | yes | {{jobs:answer}} |
| Research report | \`research\` | {{price:research}} | yes | {{jobs:research}} |
| Script | \`v1-chat-metered\` | quoted per request, from {{price:v1-chat-metered}} | yes | {{jobs:v1-chat-metered}} |
| Voiceover | \`tts-lite\` | {{price:tts-lite}} | yes | {{jobs:tts-lite}} |
| Voiceover | \`tts\`, \`tts-hd\` | quoted from the text, from {{from:tts}} and {{from:tts-hd}} | yes | {{jobs:tts,tts-hd}} |
| Images | \`v1-images-fast\`, \`v1-images-pro\` | {{price:v1-images-fast}}, {{price:v1-images-pro}} | yes | {{jobs:v1-images-fast,v1-images-pro}} |
| Image edit | \`v1-images-edit\` | {{price:v1-images-edit}} | yes | {{jobs:v1-images-edit}} |
| Image edit, pro | \`v1-images-edit-pro\` | {{price:v1-images-edit-pro}} | yes | {{jobs:v1-images-edit-pro}} |
| Transcription | \`transcribe\`, \`transcribe-pro\` | {{price:transcribe}}, {{price:transcribe-pro}} | yes | {{jobs:transcribe,transcribe-pro}} |
| Subtitles | \`srt-convert\` | {{price:srt-convert}}, or free with proof-of-work | no | {{jobs:srt-convert}} |
| Subtitles in one call | \`skill-subtitle-pipeline\` | {{price:skill-subtitle-pipeline}} | yes | {{jobs:skill-subtitle-pipeline}} |
| Dubbing | \`dub\` | quoted by tier, from {{price:dub}} | yes | {{jobs:dub}} |
| Media probe | \`media-info\` | {{price:media-info}} | no | {{jobs:media-info}} |
| Audio track to MP3 | \`audio-convert\` | {{price:audio-convert}} | no | {{jobs:audio-convert}} |
| Loudness | \`audio-normalize\` | {{price:audio-normalize}} | no | {{jobs:audio-normalize}} |

Prices come from [/api/pricing](https://agent402.tools/api/pricing) when
this page renders. Each example below is the tool's published example.

## Set up once

One client pays every stage, checking caps before each payment is signed.

\`\`\`js
import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // the caps below replace the library default
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

const a = new Agent402({
  fetch: payFetch,
  x402Client: client,  // the caps are checked on the payment that is signed
  maxPerCallUsd: 1,    // refuse any single quote above this
  dailyLimitUsd: 25,   // rolling 24 hours, this instance
});
\`\`\`

Over plain HTTP, an unpaid request answers 402 with the quote,
and your x402 or MPP client pays it:

\`\`\`bash
curl -i -X POST https://agent402.tools/api/tts \\
  -H 'Content-Type: application/json' \\
  -d '{"text":"Hello from Agent402!","voice":"alloy","format":"mp3"}'
# HTTP/2 402, the x402 accepts in PAYMENT-REQUIRED and the MPP challenges in WWW-Authenticate
\`\`\`

## 1. Research

\`answer\` (\`GET /api/answer\`) returns a short answer grounded in live web
search, with its citations:

\`\`\`js
const brief = await a.call("answer", { q: "what is the x402 payment protocol?" });
// { query, answer, citations: [{ url, snippet, number }], citationCount }
\`\`\`

\`research\` (\`POST /v1/research\`) plans sub-questions, runs several searches
and returns one cited report. It runs as a job: the client sends
\`Prefer: respond-async\` and collects the report from the job link.

\`\`\`js
const report = await a.call("research", { query: "What are the leading agentic-payment protocols in 2026 and how do they differ?", recency: "year" });
// { report, sources: [{ n, title, url, snippet }], sub_questions, meta }
\`\`\`

## 2. Script

The metered chat route quotes each request from its input and \`max_tokens\`,
so a short script costs what a short script uses. Name any id from
[/v1/models](https://agent402.tools/v1/models) in \`model\`, or leave it out for
the default.

\`\`\`js
const messages = [
  { role: "system", content: "Write a 60-second voiceover script in plain sentences." },
  { role: "user", content: brief.answer },
];
const draft = await a.call("v1-chat-metered", { max_tokens: 600, messages });
const script = draft.choices[0].message.content;
\`\`\`

The flat tiers take the same body at one price per call, from
\`/v1/nano/chat/completions\` ({{price:v1-chat-nano}}) up.

## 3. Voiceover

\`\`\`js
const voice = await a.call("tts", { text: "Hello from Agent402!", voice: "alloy", format: "mp3" });
const audio = Buffer.from(voice.audio, "base64"); // { model, voice, format, audio, chars }
\`\`\`

- **Tiers.** \`tts-lite\` for high-volume narration where timbre matters less,
  \`tts\` for natural speech, \`tts-hd\` for the most expressive delivery (it
  reads inline tags such as \`[whispering]\` as cues). One request shape for all three.
- **Length.** ${TTS_TIERS.tts.maxChars.toLocaleString("en-US")} characters a call on \`tts\` and \`tts-hd\`,
  ${TTS_TIERS["tts-lite"].maxChars.toLocaleString("en-US")} on \`tts-lite\`. Split a longer script at sentence ends and send one call per part.
- **Voices.** The ten standard names on every tier: ${[...TTS_VOICES].map((v) => "`" + v + "`").join(", ")}.
  \`tts\` and \`tts-hd\` also take the named voices listed on [/speech](https://agent402.tools/speech).
- **Formats.** ${[...TTS_FORMATS].map((f) => "`" + f + "`").join(", ")} on \`tts\` and \`tts-hd\`; ${[...TTS_LITE_FORMATS].map((f) => "`" + f + "`").join(" or ")} on \`tts-lite\`.

## 4. Images

\`/v1/images/fast\` and \`/v1/images/pro\` take a prompt and return one picture
inline on the OpenAI images wire; pro is the higher-fidelity tier.

\`\`\`js
const cover = await a.call("v1-images-fast", { prompt: "A minimalist line drawing of a lighthouse at dawn" });
const jpeg = Buffer.from(cover.data[0].b64_json, "base64");
\`\`\`

\`/v1/images/edits\` changes a picture you already have: send one to four PNG
or JPEG references (base64 or \`data:\` URLs) and describe the change in the
prompt. The output follows the first reference's aspect ratio.

\`\`\`js
const ref = "data:image/jpeg;base64," + cover.data[0].b64_json;
const edited = await a.call("v1-images-edit", { prompt: "Add a warm sunrise glow behind the lighthouse", image: ref });
\`\`\`

## 5. Transcription

\`transcribe\` reads audio from a public URL, up to ${STT_TIERS.transcribe.maxMinutes} minutes
(\`transcribe-pro\` up to ${STT_TIERS["transcribe-pro"].maxMinutes}${sttLongEnabled() ? `, \`transcribe-long\` up to ${STT_TIERS["transcribe-long"].maxMinutes}` : ""}) and ${Math.round(STT_MAX_AUDIO_BYTES / 1024 / 1024)} MB. Add
\`diarize: true\` for speaker labels and word timestamps, which the subtitle
stage turns into timed cues.

\`\`\`js
const t = await a.call("transcribe", { url: "https://agent402.tools/fixtures/sample-speech.wav", diarize: true });
// { text, language, duration, speakers, words: [{ word, start, end, speaker }] }
\`\`\`

For audio you hold as bytes, \`POST /v1/audio/transcriptions\` takes the same
models as a multipart \`file\` upload (\`/v1/pro/audio/transcriptions\` for the
longer cap).

## 6. Subtitles

\`srt-convert\` turns timed cues into SRT, WebVTT, plain text or JSON. It is
pure CPU, so agent402-client pays it with a proof-of-work solution and no
wallet.

\`\`\`js
const words = t.words.filter((w) => w.word.trim() && w.start != null);
const cues = [];
for (let i = 0; i < words.length; i += 7) {
  const line = words.slice(i, i + 7);
  cues.push({ start: Math.round(line[0].start * 1000), end: Math.round(line.at(-1).end * 1000), text: line.map((w) => w.word).join(" ") });
}
const subs = await a.call("srt-convert", { cues, to: "srt" });
// { detected, to, count, result }: result is the SRT file
\`\`\`

The subtitle-pipeline skill pack runs transcribe, srt-convert and text-stats
in one payment. Its file is one cue spanning the clip, so use the diarized
words above when each line needs its own timing. When SRT is all you need,
\`transcribe\` with \`format: "srt"\` returns the file in \`srt\`, cut
from the same word timestamps, with no second call. It cannot be combined
with a named \`model\`: those timestamps come from the speaker-label model,
so the pair is refused with a 400.

\`\`\`js
const pack = await a.call("skill-subtitle-pipeline", { url: "https://agent402.tools/fixtures/sample-speech.wav", format: "vtt" });
\`\`\`

## 7. Dubbing

\`dub\` translates a text and speaks the translation in one call. \`tier\`
\`"hd"\` speaks it on the tts-hd voice, and the quote is the sum of the two
steps. The text cap applies to the translation.

\`\`\`js
const es = await a.call("dub", { text: "Hello from Agent402! Every tool is paid per call.", targetLanguage: "es", voice: "nova", format: "mp3", json: true });
// { translation, detectedSourceLanguage, targetLanguage, tier, voice, format, audio, chars }
\`\`\`

Without \`json: true\` the answer is the audio bytes, with the translation in
the \`X-Dub-Translation\` header (base64 JSON).

## 8. Media checks

Each reads a public URL and runs ffprobe or ffmpeg on it.

\`\`\`js
const info = await a.call("media-info", { url: "https://agent402.tools/fixtures/sample-audio.wav" });
// { formatName, durationSec, bitrate, bytes, streams: [{ type, codec, sampleRate, channels }] }
const level = await a.call("audio-normalize", { url: "https://agent402.tools/fixtures/sample-audio.wav", targetLufs: -16 });
// { format: "mp3", targetLufs, truePeakDb, bytes, mp3Base64 }
const track = await a.call("audio-convert", { url: "https://agent402.tools/fixtures/sample-audio.wav", bitrate: "192k" });
// { format: "mp3", bitrate, bytes, mp3Base64 }: the audio track of a video, as MP3
\`\`\`

## End to end

The stages that read a URL (transcription, the media checks) need the audio
at a public address, so put each file where your pipeline keeps its media. Stages that need only the script run side by side.

\`\`\`js
// Your storage: put the bytes somewhere public and return the URL.
async function publish(name, bytes) {
  throw new Error("upload " + name + " (" + bytes.length + " bytes) and return its public URL");
}

const topic = "what is the x402 payment protocol?";
const brief = await a.call("answer", { q: topic });

const messages = [
  { role: "system", content: "Write a 60-second voiceover script in plain sentences." },
  { role: "user", content: brief.answer },
];
const draft = await a.call("v1-chat-metered", { max_tokens: 600, messages });
const script = draft.choices[0].message.content;

const [voice, cover, es] = await Promise.all([
  a.call("tts", { text: script, voice: "nova", format: "mp3" }),
  a.call("v1-images-fast", { prompt: "Cover art as a minimalist line drawing: " + topic }),
  a.call("dub", { text: script, targetLanguage: "es", voice: "nova", format: "mp3", json: true }),
]);

const rawUrl = await publish("episode-raw.mp3", Buffer.from(voice.audio, "base64"));
const level = await a.call("audio-normalize", { url: rawUrl, targetLufs: -16 });
const episodeUrl = await publish("episode.mp3", Buffer.from(level.mp3Base64, "base64"));
const info = await a.call("media-info", { url: episodeUrl });

const t = await a.call("transcribe", { url: episodeUrl, diarize: true });
const words = t.words.filter((w) => w.word.trim() && w.start != null);
const cues = [];
for (let i = 0; i < words.length; i += 7) {
  const line = words.slice(i, i + 7);
  cues.push({ start: Math.round(line[0].start * 1000), end: Math.round(line.at(-1).end * 1000), text: line.map((w) => w.word).join(" ") });
}
const subs = await a.call("srt-convert", { cues, to: "srt" });

console.log(info.durationSec, subs.count, es.translation, a.spendingSummary());
\`\`\`

Cite the sources \`brief.citations\` names in the episode's show notes;
\`a.spendingSummary()\` totals what the run spent.

## Pipeline notes

### Slow stages and jobs

A route runs as a job when its [/api/pricing](https://agent402.tools/api/pricing)
row carries an \`async\` block. In this recipe:

- \`research\` requires one: send \`Prefer: respond-async\` (202 and a job
  link at once) or \`Prefer: wait=<maxSeconds>\`; a paid call with neither
  is answered 400 before any payment. agent402-client sends the header for you.
- \`v1-images-fast\` and \`v1-images-pro\` take \`Prefer: respond-async\` on
  request. They answer in seconds, so waiting on the connection also works.
- Every other stage answers on the connection, and the header is ignored there.

A client address runs ${ASYNC_JOBS_PER_CLIENT} jobs at once, so a batch of
research reports is a queue on your side.

### Spend caps

On the quoted stages (\`tts\`, \`tts-hd\`, \`dub\`, metered chat) the caps
read the quote for that request, so a longer script meets the cap before it
is paid. Each client's caps are on
[buying at volume](/guides/buying-at-volume#spend-caps-in-the-clients).

### At volume

A pipeline that renders hundreds of episodes meets the per-address limits,
retries and replay rules on [buying at volume](/guides/buying-at-volume):
send an \`Idempotency-Key\` per stage so a stage repeated within ten minutes
returns its first answer to the same ${keyedReplayShort(false)}
([${KEYED_REPLAY_RULES_LABEL}](${KEYED_REPLAY_RULES_PATH})), and wait \`Retry-After\` on a 429 or 503.

### Choosing a rail

${PIPELINE_TOKEN} run long enough that they take x402 exact on
EVM chains only; their /api/pricing rows list those \`networks\`. Every other
stage here takes every offered chain, over x402 or MPP.

| Rail | When it settles | A stage that fails |
|---|---|---|
| x402 exact on an EVM chain | after the tool answers, only for a response under 400 | not charged |
| x402 exact on Solana | after the tool answers, only for a response under 400 | not charged |
| MPP \`evm\` charge | the same x402 settlement underneath | not charged |
| MPP Tempo pull (a signed transaction) | broadcast after the tool answers, only for a response under 400 | not charged on Tempo pull: the transaction is not broadcast. ${SETTLE_FIRST_SENTENCE} |
| MPP Tempo push (a transfer already sent) | final before the call runs | the transfer is booked as a refund owed to the paying wallet, repaid after on-chain proof |

${SETTLE_FIRST_SENTENCE}

Tempo is offered on every stage except ${PIPELINE_TOKEN}. A pull credential
is \`payload\` type \`transaction\`, a push credential \`payload\` type
\`hash\`. For a pipeline, pay with pull credentials: pin \`mode: "pull"\` on the Tempo charge method, since a
JSON-RPC wallet account sends push by default. If your connection closes
before the answer, a pull payment can still be broadcast, and it is then
booked as owed in the same way.

\`\`\`js
import { Mppx, tempo } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY);
const mpp = Mppx.create({ methods: [tempo.charge({ account, mode: "pull" })], polyfill: false });
const res = await mpp.fetch("https://agent402.tools/api/tts", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "Hello from Agent402!", voice: "alloy", format: "mp3" }),
});
console.log(res.status, res.headers.get("payment-receipt"));
\`\`\`

The agent402-client caps read x402 quotes. On Tempo, compare each
challenge's amount with your own ceiling before your MPP client pays it. The
MPP methods this instance offers are listed at
[/.well-known/x402](https://agent402.tools/.well-known/x402), and the wire
itself is in [x402 and MPP](/guides/x402-and-mpp).
`,
  },
  {
    slug: "durable-memory-for-agents",
    metaDescription: "How agents keep state across sessions and share it across owners with wallet-keyed memory: writes, cross-wallet grants, audit logs and recall.",
    title: "Durable memory for AI agents, no accounts, the wallet is the identity",
    seoTitle: "Durable memory for AI agents, keyed to the wallet",
    description:
      "How autonomous agents persist state across sessions and share it across owners using wallet-keyed memory: writes, cross-wallet grants, tamper-evident audit logs, and semantic recall, authenticated by payment, not API keys.",
    md: `
Agent sessions are ephemeral. The container that did three hours of careful
research is garbage-collected an hour later, and tomorrow's run starts blank.
Persisting state sounds easy until you ask *what identity the state is keyed
to*. An autonomous agent can't sign up for a database, store an API key
safely, or do an OAuth dance.

It already holds the answer: **its wallet**. On
[agent402.tools](https://agent402.tools), the x402 payment that accompanies
every call proves control of a private key, so the paying wallet *is* the
authenticated identity, with zero credentials to store or leak.

## Write today, read next week, different machine

\`\`\`bash
# machine A, today ({{price:memory-write}})
POST /api/memory   {"key":"deploy-fix","value":{"cause":"build OOM","fix":"NODE_VERSION=22"}}

# machine B, next week: same wallet key, nothing else
GET  /api/memory?key=deploy-fix
\`\`\`

Namespaces are isolated per wallet: only the owner wallet, or a wallet it
grants access to (below), can read a key. TTLs expire what shouldn't live forever; deletes are owner-only.

## The unusual part: memory shared across owners

Two agents that **don't share an owner** can share state: payment identity is
the only primitive needed:

\`\`\`bash
# wallet A grants wallet B read access (time-boxed)
POST /api/memory/grant   {"grantee":"0xB…","mode":"read","ttlSeconds":86400}

# wallet B reads A's namespace by naming the owner
GET  /api/memory?key=deploy-fix&owner=0xA…
\`\`\`

Add \`POST /api/memory/incr\`, an atomic counter, and you have a
coordination primitive: two independent agents handing off jobs through one
shared number, no race conditions. Every access lands in a **hash-chained,
tamper-evident audit log** (\`GET /api/memory/log\`) so the namespace owner can
prove who did what, when.

## Semantic recall, no embeddings API required

\`\`\`bash
POST /api/memory/remember  {"text":"Railway deploy failed: build out of memory"}
POST /api/memory/recall    {"query":"why did the deploy break?","k":3}
\`\`\`

Store prose now, search it by meaning later. The default scorer is local and
deterministic: it calls no model and no external API.

## Why not just use a database?

You could, if you can keep credentials, run migrations, and pay a monthly
bill. The point of wallet-keyed memory is that an agent **mid-task** can't do
any of that, and doesn't need to: the credential it already holds for payment
doubles as its identity, a write costs {{price:memory-write}} and a read {{price:memory-read}}, and state outlives
any single sandbox. The [memory page](/memory) lists every memory tool with
its price, whose namespace a call reads and how long it is kept. The whole
implementation is [open source](${REPO_URL}); see the
[memory wiki page](${repoUrl("wiki/Memory-and-Coordination")})
for the full API.
`,
  },
  {
    slug: "weather-for-agents",
    metaDescription: "Weather an agent can act on, paid per call: frost and rain odds, degree days, solar and wind output, marine windows, flood outlooks and climate risk.",
    title: "Weather for AI agents",
    seoTitle: "Weather for AI agents, paid per call",
    description:
      "Frost odds, degree days, sea windows, flood and climate risk.",
    md: `
A weather API answers "what is the temperature". An agent usually needs
something narrower: will it frost on Tuesday, how much heating load is coming,
is there a four-hour window to sail, is the river near the warehouse rising.
Each tool below answers one of those questions in one call, from Open-Meteo's
models, paid per call in USDC over x402 or MPP. Every tool takes coordinates
or a place name, and every answer names its source and credits it.

## Forecasts and the windows inside them

- [\`weather-daily\`](/tools/weather-daily) ({{price:weather-daily}}) and [\`weather-hourly\`](/tools/weather-hourly) ({{price:weather-hourly}}): the forecast itself, anywhere on Earth.
- [\`weather-window\`](/tools/weather-window) ({{price:weather-window}}): the stretches of hours that meet your limits for rain, wind and temperature, longest first.
- [\`weather-thresholds\`](/tools/weather-thresholds) ({{price:weather-thresholds}}): frost, heat, wind and rain rules checked against the hourly forecast, with the first and last hour each is met.
- [\`forecast-accuracy\`](/tools/forecast-accuracy) ({{price:forecast-accuracy}}): how close the day-ahead forecast has come at that place, so an agent knows how far to trust it.

## Probabilities, not single numbers

[\`weather-probability\`](/tools/weather-probability) ({{price:weather-probability}}) counts up to 82 ensemble
members and returns the share past your threshold or inside your bracket: the
chance of frost, of 20 mm of rain, of a high above your limit.
[\`forecast-skill\`](/tools/forecast-skill) ({{price:forecast-skill}}) shows how the forecast for one date
moved across the last seven runs, which says how settled it is.

## Energy

- [\`degree-days\`](/tools/degree-days) ({{price:degree-days}}): heating, cooling and growing degree days, past and forecast, each day labeled.
- [\`seasonal-outlook\`](/tools/seasonal-outlook) ({{price:seasonal-outlook}}): weekly or monthly anomalies for about six weeks or six months.
- [\`solar-forecast\`](/tools/solar-forecast) ({{price:solar-forecast}}) and [\`wind-power-forecast\`](/tools/wind-power-forecast) ({{price:wind-power-forecast}}): expected energy for your system, by day.
- [\`solar-history\`](/tools/solar-history) ({{price:solar-history}}): satellite-measured yield by month, for siting.
- The [\`skill-energy-weather\`](/skills/energy-weather) pack ({{price:skill-energy-weather}}) runs degree days, the outlook and both power forecasts in one call.

## Marine and air

- [\`marine-forecast\`](/tools/marine-forecast) ({{price:marine-forecast}}): each day's waves, swell, Douglas sea state, sea temperature and wind in knots, plus every window inside your wave and wind limits. For planning, not navigation.
- The [\`skill-marine-weather\`](/skills/marine-weather) pack ({{price:skill-marine-weather}}) adds the land forecast and daylight at the same point.
- [\`air-quality-forecast\`](/tools/air-quality-forecast) ({{price:air-quality-forecast}}): five days of US and European AQI with the worst hour, and pollen in Europe.

## Flood and climate risk

- [\`flood-outlook\`](/tools/flood-outlook) ({{price:flood-outlook}}): GloFAS river discharge for the next 30 days at the main river near a point, rated against that river's own 2 to 50-year return levels, with one outlook word. It is model output, not an official warning.
- [\`weather-anomaly\`](/tools/weather-anomaly) ({{price:weather-anomaly}}): how a past stretch compared with the 1991-2020 normal.
- [\`climate-projection\`](/tools/climate-projection) ({{price:climate-projection}}): seven CMIP6 models' median and range for a measure, to 2050.
- [\`climate-risk-report\`](/tools/climate-risk-report) ({{price:climate-risk-report}}): the past year against the normal with degree days, the flood outlook and the 2041-2050 projection, as one report written by code from the data. Information only, not an engineering, insurance or investment assessment.
- [\`elevation-profile\`](/tools/elevation-profile) ({{price:elevation-profile}}): terrain height for up to 100 points, with climb, descent and the steepest leg.

## Calling one

\`\`\`bash
curl -i "https://agent402.tools/api/weather-probability?place=Chicago&variable=temperature_min&op=lte&value=0"
\`\`\`

The first answer is a 402 naming the price; any x402 or MPP client pays it and
retries. On the hosted MCP connector, \`catalog.find\` with "frost forecast" or
"flood forecast" returns the tool with its input schema, and \`catalog.call\`
runs it. Weather data by Open-Meteo.com (CC BY 4.0).
`,
  },
  {
    slug: "sec-filings-api-for-ai-agents",
    metaDescription: "An AI agent reads SEC filings, XBRL financials, insider trades and EDGAR full-text search, paid per call from a wallet, with no API key.",
    title: "SEC filings API for AI agents, pay per call",
    seoTitle: "SEC filings API for AI agents, pay per call",
    description:
      "A company's latest 10-K, 10-Q or 8-K, its reported financials, Form 4 insider trades and full-text search across EDGAR, one paid call each.",
    md: () => `
An AI agent can read SEC filings by calling Agent402's EDGAR routes and paying
for each call: from its own wallet over x402${mppOffered() ? " or MPP" : ""}${CREDITS_ON ? `, or with a prepaid credits key bought by ${creditsPayShort()}` : ""}.
Paying from a wallet needs no subscription and no API key.
[\`edgar-filings\`](/tools/edgar-filings) returns a company's latest filings for
{{price:edgar-filings}} a call.

## Which tool answers which question

| Question | Tool | Price per call |
| --- | --- | --- |
| What did the company file most recently (10-K, 10-Q, 8-K, S-1, Form 4)? | [\`edgar-filings\`](/tools/edgar-filings) | {{price:edgar-filings}} |
| What is this ticker's CIK? | [\`edgar-company-lookup\`](/tools/edgar-company-lookup) | {{price:edgar-company-lookup}} |
| Which XBRL figures (revenue, assets and the rest) did it report? | [\`edgar-company-facts\`](/tools/edgar-company-facts) | {{price:edgar-company-facts}} |
| How did one figure change across filings? | [\`edgar-company-concept\`](/tools/edgar-company-concept) | {{price:edgar-company-concept}} |
| Which officers and directors bought or sold? | [\`edgar-insider-trades\`](/tools/edgar-insider-trades) | {{price:edgar-insider-trades}} |
| What does an investment manager hold (13F)? | [\`edgar-13f-holdings\`](/tools/edgar-13f-holdings) | {{price:edgar-13f-holdings}} |
| Which filings contain a phrase? | [\`edgar-search\`](/tools/edgar-search) | {{price:edgar-search}} |

The [SEC filings deep-dive](/skills/sec-filings-deep-dive) pack runs the EDGAR
routes above in one call for {{price:skill-sec-filings-deep-dive}}.

## Try it with curl

\`\`\`bash
curl -i "https://agent402.tools/api/edgar-filings?ticker=AAPL&form=10-K"
\`\`\`

The first answer is HTTP 402 with the price and the ways to pay. A client that
pays it sends the same request again and gets the filings, newest first, each
with its form, filing date, report date, accession number and a link to the
document on the SEC's EDGAR site.${CREDITS_ON ? ` With a credits key, one request is enough:

\`\`\`bash
curl -H "Authorization: Bearer a402_..." "https://agent402.tools/api/edgar-filings?ticker=AAPL&form=10-K"
\`\`\`` : ""}

## From code

${buyerSdkMd("edgar-filings", '{ ticker: "AAPL", form: "10-K" }', "filings")}

## From an MCP client

${buyerMcpMd("edgar-filings", '{ "ticker": "AAPL", "form": "10-K" }')}

## How to pay

${buyerPayWaysMd()}

## Source

Filings are public records the U.S. Securities and Exchange Commission
publishes on EDGAR, and each filing row links its document there. Agent402
is not affiliated with or endorsed by the SEC. Information only, not investment
advice.
`,
    faq: () => [
      { q: "Do I need an account or an API key to get SEC filings?", a: `No account or API key is needed to pay from a wallet: the agent pays each call over x402${mppOffered() ? " or MPP" : ""} and the payment is the access.${CREDITS_ON ? ` A prepaid credits key bought by ${creditsPayShort()} works too.` : ""}` },
      { q: "How much does an SEC filings call cost?", a: "edgar-filings costs {{price:edgar-filings}} a call, edgar-company-facts {{price:edgar-company-facts}} and edgar-search {{price:edgar-search}}. Every price is in the 402 before anything is paid." },
      { q: "Can I pay by credit card instead of crypto?", a: buyerCardAnswer() },
      { q: "Is a failed call charged?", a: buyerFailedAnswer() },
    ],
  },
  {
    slug: "crypto-price-api-for-ai-agents",
    metaDescription: "An AI agent reads a checked current crypto price for up to 25 coins in one call, paid per request in USDC over x402 from a wallet, with no API key.",
    title: "Crypto price API for AI agents, pay per request",
    seoTitle: "Crypto price API for AI agents, pay per request",
    description:
      "Checked current prices for coins by symbol, by contract address or by Solana mint, one paid request each.",
    md: () => `
An AI agent can get a coin's current price by calling
[\`crypto-price\`](/tools/crypto-price) and paying {{price:crypto-price}} per request: in USDC
from its own wallet over x402${mppOffered() ? " or MPP" : ""}${CREDITS_ON ? `, or with a prepaid credits key bought by ${creditsPayShort()}` : ""}.
One request reads up to 25 coins. Paying from a wallet needs no subscription and no
API key.

## Which tool answers which question

| Question | Tool | Price per call |
| --- | --- | --- |
| What is BTC, ETH or SOL worth now? (symbols or coin ids, up to 25) | [\`crypto-price\`](/tools/crypto-price) | {{price:crypto-price}} |
| What is this token worth? (contract address on a named platform, up to 25) | [\`coin-price-by-contract\`](/tools/coin-price-by-contract) | {{price:coin-price-by-contract}} |
| What is this ERC-20 worth in USD? (one contract and network) | [\`token-price\`](/tools/token-price) | {{price:token-price}} |
| What are these Solana mints worth? (up to 50, priced from on-chain pool accounts) | [\`sol-price\`](/tools/sol-price) | {{price:sol-price}} |
| How did a token move over the last N days? | [\`token-price-history\`](/tools/token-price-history) | {{price:token-price-history}} |

\`crypto-price\` and \`coin-price-by-contract\` check each USD price against a second
source where one lists it and say whether they agree. Each answer is a checked
current price with its age and a staleness flag, not a market-data feed: no
price series, volume or market cap figures come back.
\`token-price-history\` answers computed statistics (change, volatility,
drawdown), not the series behind them.

## Try it with curl

\`\`\`bash
curl -i "https://agent402.tools/api/crypto-price?coins=BTC,ETH&currency=usd"
\`\`\`

The first answer is HTTP 402 with the price and the ways to pay. A client that
pays it sends the same request again and gets each coin's price, its age, a
staleness flag and the second-source check.${CREDITS_ON ? ` With a credits key, one request is enough:

\`\`\`bash
curl -H "Authorization: Bearer a402_..." "https://agent402.tools/api/crypto-price?coins=BTC,ETH&currency=usd"
\`\`\`` : ""}

## From code

${buyerSdkMd("crypto-price", '{ coins: "BTC,ETH", currency: "usd" }', "prices")}

## From an MCP client

${buyerMcpMd("crypto-price", '{ "coins": "BTC,ETH", "currency": "usd" }')}

## How to pay

${buyerPayWaysMd()}

\`crypto-price\` and \`coin-price-by-contract\` answers carry a \`credit\` field
with the attribution their market data source requires. Information only, not investment advice.
`,
    faq: () => [
      { q: "Can an AI agent pay per request for crypto prices in USDC?", a: `Yes. crypto-price answers HTTP 402 with its price of {{price:crypto-price}}, the agent's wallet signs a USDC payment over x402, and the same request sent again returns the prices.${mppOffered() ? " MPP clients pay the same 402." : ""}` },
      { q: "How many coins does one request cover?", a: "crypto-price and coin-price-by-contract read up to 25 coins or contracts per request, and sol-price up to 50 Solana mints." },
      { q: "Can I pay by credit card instead of crypto?", a: buyerCardAnswer() },
      { q: "Is a failed request charged?", a: buyerFailedAnswer() },
    ],
  },
  {
    slug: "one-api-for-search-screenshots-pdf-ocr",
    metaDescription: `One API with hundreds of tools: web search, screenshots, PDF and OCR. Pay per call${CREDITS_ON ? " by card or from a wallet" : " from a wallet"}, most ${TYPICAL_PRICE_RANGE.text} each.`,
    title: "One API with hundreds of tools: search, screenshots, PDF, OCR, pay per call",
    seoTitle: "One API: search, screenshots, PDF, OCR, pay per call",
    description:
      "One address for web search, screenshots, PDF reading, OCR and hundreds more tools, each priced per call.",
    md: () => `
Agent402 is one API with 500+ tools, among them web search, screenshots, PDF
reading and OCR, and you pay for each call on its own. Most tools cost
${TYPICAL_PRICE_RANGE.text} per call, paid ${CREDITS_ON ? "by card with prepaid credits, or from a crypto wallet if you have one" : `from a crypto wallet over x402${mppOffered() ? " or MPP" : ""}`}.

## What each job costs

| Job | Tool | Price per call |
| --- | --- | --- |
| Search the web | [\`search\`](/tools/search) | {{price:search}} |
| Search the news | [\`search-news\`](/tools/search-news) | {{price:search-news}} |
| Get a written answer with its sources (model-backed) | [\`answer\`](/tools/answer) | {{price:answer}} |
| Read a web page as markdown | [\`extract\`](/tools/extract) | {{price:extract}} |
| Read a page built with JavaScript, in a real browser | [\`render\`](/tools/render) | {{price:render}} |
| Take a screenshot of a page (PNG) | [\`screenshot\`](/tools/screenshot) | {{price:screenshot}} |
| Get the text of a PDF | [\`pdf\`](/tools/pdf) | {{price:pdf}} |
| Turn a PDF into markdown | [\`pdf-to-markdown\`](/tools/pdf-to-markdown) | {{price:pdf-to-markdown}} |
| Read the text in an image (OCR) | [\`image-ocr\`](/tools/image-ocr) | {{price:image-ocr}} |

The same API also has weather, exchange rates, company filings, barcodes,
speech, image tools and more. [Browse all the tools](/tools) or read every price
as data at [/api/pricing](/api/pricing).

## Start in three steps

${CREDITS_ON ? `1. [Buy credits](/credits): sign in with your email, choose a pack and pay by ${creditsPayShort({ noCrypto: true })}.
2. Copy your key. It starts with \`a402_\`, is shown once after you pay and is
   emailed to you.
3. Send the same key with each paid call. It works for most paid tools; leave it
   out for the free ones.` : `1. Set up a wallet that holds a few dollars of USDC: [how to pay](/how-to-pay).
2. Call a tool. The first answer is HTTP 402 with the price and the ways to pay.
3. Pay it from the wallet and send the same request again.`}

Search the web, then save a screenshot of a page:

\`\`\`bash
${CREDITS_ON ? `curl "https://agent402.tools/api/search?q=ocean+tides" \\
  -H "Authorization: Bearer a402_YOUR_KEY"

curl "https://agent402.tools/api/screenshot?url=https://example.com" \\
  -H "Authorization: Bearer a402_YOUR_KEY" -o page.png` : `curl -i "https://agent402.tools/api/screenshot?url=https://example.com"`}
\`\`\`

${CREDITS_ON ? `Read the text in an image:

\`\`\`bash
curl -X POST https://agent402.tools/api/image-ocr \\
  -H "Authorization: Bearer a402_YOUR_KEY" \\
  -H 'Content-Type: application/json' -d '{"url":"https://YOUR-SITE/receipt.png"}'
\`\`\`

` : ""}## Let the agent choose the tool

Describe the job to \`/api/find\`, which costs nothing. It answers the tools that match,
each with its price, its inputs and an example request:

\`\`\`bash
curl "https://agent402.tools/api/find?q=read+text+in+an+image"
\`\`\`
${creditsConnectorOn() ? `
In Claude, [add the connector](/paid-mcp-tools) and ask in your own words.
` : ""}
## How to pay

${buyerPayWaysMd({ cardFirst: true })}
`,
    faq: () => [
      { q: "Is there one API for search, screenshots, PDF and OCR?", a: "Yes. Agent402 serves all four, and 500+ tools in all, from one address, and you can pay for all four the same way." },
      { q: "How much does each call cost?", a: "A web search costs {{price:search}}, a screenshot {{price:screenshot}}, a PDF as text {{price:pdf}} and OCR on an image {{price:image-ocr}}. Every price is listed before you pay." },
      { q: "Can I pay by credit card instead of crypto?", a: buyerCardAnswer() },
      { q: "Do I need a separate key for each tool?", a: CREDITS_ON ? "No. One credits key pays for most paid tools. Memory and usage calls, and calls that buy from an outside seller, are paid from a crypto wallet." : "No. A wallet pays each call, so there is no key for any tool." },
      { q: "Is a failed call charged?", a: CREDITS_ON ? "A credits key is debited only when the call succeeds. Paying from a wallet has its own rules, above." : buyerFailedAnswer() },
    ],
  },
  {
    slug: "web-scraping-api-for-ai-agents",
    metaDescription: `An AI agent browses the web through one API: search, read a page as markdown, render JavaScript pages in a real browser. ${CREDITS_ON ? "Pay per call by card or wallet." : "Pay per call from a wallet."}`,
    title: "Web scraping API for AI agents, pay per call",
    seoTitle: "Web scraping API for AI agents, pay per call",
    description:
      "Turn a web page into clean markdown, render a JavaScript page in a real browser, crawl a site or read a PDF, one paid call each.",
    md: () => `
An AI agent can browse the web with three calls: [\`search\`](/tools/search) finds
pages for {{price:search}} a call, [\`extract\`](/tools/extract) reads one as markdown
for {{price:extract}}, and [\`render\`](/tools/render) reads a JavaScript page in a
real browser for {{price:render}}. ${CREDITS_ON ? `Pay by ${creditsPayShort()} with a prepaid credits key, or from the agent's own
wallet over x402${mppOffered() ? " or MPP" : ""}. Neither way needs a subscription, and a wallet needs no API key.` : `Each call is paid from the agent's own wallet over x402${mppOffered() ? " or MPP" : ""}, with no
subscription and no API key.`}

## Which tool answers which job

| Job | Tool | Price per call |
| --- | --- | --- |
| Find pages on a topic with a live web search | [\`search\`](/tools/search) | {{price:search}} |
| Read one page's article text as markdown | [\`extract\`](/tools/extract) | {{price:extract}} |
| Read a page that builds its content with JavaScript, in a real headless browser | [\`render\`](/tools/render) | {{price:render}} |
| Crawl a site from a start URL, each page as markdown (up to 20 pages) | [\`site-crawl\`](/tools/site-crawl) | {{price:site-crawl}} |
| Read a PDF as markdown | [\`pdf-to-markdown\`](/tools/pdf-to-markdown) | {{price:pdf-to-markdown}} |
| Convert HTML you already have to markdown | [\`html-to-markdown\`](/tools/html-to-markdown) | {{price:html-to-markdown}} |

To take a screenshot or click through a site step by step, see the [headless browser guide](/guides/headless-browser-api-for-llm-agents).

Page text comes back marked as untrusted content, and \`hiddenContent\` reports
text the page hides from a reader and quotes any of it that reads as an
instruction to an AI. \`extract\`, \`render\`, \`site-crawl\` and \`pdf-to-markdown\` honor
the site's robots.txt. \`html-to-markdown\` fetches nothing, so it also runs free
with [proof-of-work](/guides/proof-of-work-free-tier).

## Try it with curl

\`\`\`bash
curl -i -X POST https://agent402.tools/api/extract \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com"}'
\`\`\`

The first answer is HTTP 402 with the price and the ways to pay. A client that
pays it sends the same request again and gets the title, byline, excerpt, word
count and the page as markdown. For a JavaScript page, send the same body to
\`/api/render\`.${CREDITS_ON ? ` With a credits key, one request is enough:

\`\`\`bash
curl -X POST https://agent402.tools/api/extract -H "Authorization: Bearer a402_..." \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com"}'
\`\`\`` : ""}

## From code

${buyerSdkMd("extract", '{ url: "https://example.com" }', "page")}

## From an MCP client

${buyerMcpMd("extract", '{ "url": "https://example.com" }')}

## How to pay

${buyerPayWaysMd()}
`,
    faq: () => [
      { q: "Which API lets an AI agent browse the web?", a: "Agent402 does it with separate calls, each priced on its own: search finds pages ({{price:search}}), extract reads a page as markdown ({{price:extract}}), render reads a JavaScript page in a real browser ({{price:render}}), and browser-session clicks and types through a site ({{price:browser-session}} a step, paid from a wallet)." },
      { q: "How do I turn a web page into markdown for an AI agent?", a: "Send the URL to extract (POST /api/extract with a url field). It answers the page's main text as markdown with its title, byline and word count. Use render instead when the page builds its content with JavaScript." },
      { q: "How much does a scraping call cost?", a: "extract costs {{price:extract}} a call, render {{price:render}} and site-crawl {{price:site-crawl}} for up to 20 pages. Every price is in the 402 before anything is paid." },
      { q: "Can I pay by credit card instead of crypto?", a: buyerCardAnswer() },
      { q: "Is a failed call charged?", a: buyerFailedAnswer() },
    ],
  },
  {
    slug: "add-paid-tools-to-mcp-client",
    metaDescription: "Add an MCP server with paid tools to Claude Code, Claude Desktop, Codex or Grok Build: agent402-mcp on npm, paid per use over x402 or with credits.",
    title: "Add paid tools to your MCP client, pay per use",
    seoTitle: "MCP server with paid tools, pay per use",
    description:
      "One MCP server from npm gives an agent 500+ tools it finds by task and pays per call, with spend caps you set.",
    md: () => `
To add paid tools to an MCP client such as Claude Code, Claude Desktop, Codex
or Grok Build, add the [\`agent402-mcp\`](/integrations/mcp) server from npm and give it a
wallet${CREDITS_ON ? " or a prepaid credits key" : ""}. The agent then finds 500+ tools by task and pays for each call
itself, in USDC over x402${CREDITS_ON ? ` or from credits bought by ${creditsPayShort()}` : ""}. Pure-CPU tools run free with
proof-of-work.

## Add the server

\`\`\`bash
npx -y agent402-mcp@${AGENT402_MCP_VERSION} init
\`\`\`

\`init\` finds the MCP clients on this computer, shows each change and makes it
when you say yes, then proves the setup with one free proof-of-work call. To add
it by hand, put this in the client's MCP config:

\`\`\`json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT402_MAX_PER_CALL": "0.05", "AGENT402_BUDGET": "5" }
    }
  }
}
\`\`\`

## Give it a way to pay

\`\`\`bash
npx -y agent402-mcp@${AGENT402_MCP_VERSION} setup        # stores a wallet key in the OS credential store
npx -y agent402-mcp@${AGENT402_MCP_VERSION} wallet new   # or makes a new wallet and prints its address
\`\`\`

Fund the wallet with a few dollars of USDC on Base; a Base payment needs no ETH.
\`SOLANA_AGENT_KEY\` pays in USDC on Solana instead.${CREDITS_ON ? ` With no wallet, set
\`AGENT402_CREDITS_KEY\` to a [credits key](/credits) bought by ${creditsPayShort()}: it pays
Agent402's own tools with no crypto.` : ""} \`AGENT402_MAX_PER_CALL\` refuses any call priced
above it, and \`AGENT402_BUDGET\` caps what the session spends.

## Or the hosted connector

\`\`\`bash
claude mcp add --transport http -s user agent402 https://agent402.tools/mcp
\`\`\`

The free tools answer straight away, and the paid ones {{connectorPaidAnswer}}.${creditsConnectorOn() ? ` The address \`https://agent402.tools${CREDITS_CONNECTOR_PATH}\` signs in by email instead and
pays from your credits balance under a daily cap you set.` : ""}

## A paid call

The agent describes the task to \`catalog.find\`, which answers the best tool
with its price and inputs, and runs it with \`catalog.call\`:

\`\`\`json
{ "slug": "edgar-filings", "params": { "ticker": "AAPL", "form": "10-K" } }
\`\`\`

[\`edgar-filings\`](/tools/edgar-filings) costs {{price:edgar-filings}}; the server
pays it and returns the filings in the tool result. Most tools cost
${TYPICAL_PRICE_RANGE.text} a call.
`,
    faq: () => [
      { q: "Which MCP clients can use paid tools this way?", a: "Any client that runs a local MCP server or connects to a remote one over streamable HTTP. agent402-mcp init sets up Claude Code, Claude Desktop, Codex, Grok Build and OpenCode." },
      { q: "Do I need crypto to pay for MCP tool calls?", a: CREDITS_ON ? `No. Set AGENT402_CREDITS_KEY to a prepaid credits key bought by ${creditsPayShort()} and it pays Agent402's own tools. Routes that buy from an outside seller, and wallet-scoped routes such as memory, need a wallet.` : "Paid tools are paid in USDC from a wallet over x402. Pure-CPU tools run free with proof-of-work and need no wallet." },
      { q: "How do I stop the agent overspending?", a: "Set AGENT402_MAX_PER_CALL to refuse any call priced above it and AGENT402_BUDGET to cap what the session spends. Each tool's price is in catalog.find's answer before it runs." },
      { q: "Is a failed tool call charged?", a: buyerFailedAnswer() },
    ],
  },
  {
    slug: "headless-browser-api-for-llm-agents",
    metaDescription: `A headless browser API for LLM agents: render a JavaScript page to markdown, take a screenshot or click through a site. ${CREDITS_ON ? "Pay per call by card or wallet." : "Pay per call from a wallet."}`,
    title: "Headless browser API for LLM agents, pay per call",
    seoTitle: "Headless browser API for LLM agents, pay per call",
    description:
      "Render a JavaScript page to markdown, take a screenshot, or click and type through a site in a real headless browser, one paid call each.",
    md: () => `
An LLM agent gets a real headless browser through three tools:
[\`render\`](/tools/render) reads a JavaScript page as markdown for {{price:render}} a call,
[\`screenshot\`](/tools/screenshot) returns a PNG of a page for {{price:screenshot}}, and
[\`browser-session\`](/tools/browser-session) clicks and types through a site for
{{price:browser-session}} a step. ${CREDITS_ON ? `Pay for \`render\` and \`screenshot\` by ${creditsPayShort()} with a
prepaid credits key, or for any of the three from a wallet over x402.` : "Each call is paid from the agent's own wallet over x402."}

## Which tool answers which job

| Job | Tool | Price per call |
| --- | --- | --- |
| Read a page that builds its content with JavaScript, as markdown | [\`render\`](/tools/render) | {{price:render}} |
| Also open what the page keeps behind its own tabs, accordions and "View more" buttons | [\`render\`](/tools/render) with \`expand: true\` | {{price:render}} |
| Take a screenshot of a page, the viewport or the full page (PNG) | [\`screenshot\`](/tools/screenshot) | {{price:screenshot}} |
| Go to a page, click, type, wait and read, one step per call | [\`browser-session\`](/tools/browser-session) | {{price:browser-session}} |
| Read a page that needs no browser | [\`extract\`](/tools/extract) | {{price:extract}} |

\`render\` runs the page in headless Chromium and answers its title, word count
and text as markdown. A page whose served HTML already carries its content is
read without the browser and answers \`rendered: false\`. There is nothing to
install and no browser to host.

\`browser-session\` keeps one browser open across calls: the first call returns
\`session.id\`, and each later step sends it back. A session belongs to the
wallet that opened it, so each step is paid from that wallet over x402 on an
EVM chain such as Base, and a credits key does not pay it. A session is limited
in time and in steps; the [tool page](/tools/browser-session) lists the limits.
It does not type into password, one-time code or payment card fields, and it
does not solve CAPTCHAs or get around bot detection.

\`render\` and \`browser-session\` read public http(s) pages and check each site's
robots.txt. Page text comes back marked as untrusted content, and
\`hiddenContent\` on \`render\` reports text the page hides from a reader and
quotes any of it that reads as an instruction to an AI.

## Try it with curl

\`\`\`bash
curl -i -X POST https://agent402.tools/api/render \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com"}'
\`\`\`

The first answer is HTTP 402 with the price and the ways to pay. A client that
pays it sends the same request again and gets the title, word count and the
page as markdown.${CREDITS_ON ? ` With a credits key, one request is enough:

\`\`\`bash
curl -X POST https://agent402.tools/api/render -H "Authorization: Bearer a402_..." \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com"}'
\`\`\`

A screenshot is one GET, and the answer is the PNG file itself:

\`\`\`bash
curl "https://agent402.tools/api/screenshot?url=https://example.com" \\
  -H "Authorization: Bearer a402_..." -o page.png
\`\`\`` : ""}

## From code

${buyerSdkMd("render", '{ url: "https://example.com" }', "page")}

## From an MCP client

${buyerMcpMd("render", '{ "url": "https://example.com" }')}

## How to pay

${buyerPayWaysMd({ cardFirst: true })}
`,
    faq: () => [
      { q: "Is there a headless browser API an LLM agent can pay for per call?", a: "Yes. render reads a JavaScript page as markdown for {{price:render}} a call and screenshot returns a PNG for {{price:screenshot}}, both in headless Chromium, with nothing to install." },
      { q: "Can the agent click, type and fill in a form?", a: "Yes, with browser-session: one step per call, {{price:browser-session}} a step, for goto, click, type, wait, extract and screenshot. It is paid from a wallet over x402, it does not type into password, one-time code or payment card fields, and it does not solve CAPTCHAs." },
      // Its own credits-on answer: the shared one says the key pays "these routes", and browser-session takes a wallet.
      { q: "Can I pay by credit card instead of crypto?", a: CREDITS_ON ? `Yes, for render and screenshot. Prepaid credits are bought by ${creditsPayPhrase({ noCrypto: true })} at agent402.tools/credits, and the credits key pays both with no wallet and no crypto. browser-session is paid from a wallet.` : buyerCardAnswer() },
      { q: "Is a failed call charged?", a: buyerFailedAnswer() },
    ],
  },
  {
    slug: "web-search-api-with-citations-for-ai",
    metaDescription: `A web search API with citations for AI agents: a written answer with its sources (model-backed), or ranked results. ${CREDITS_ON ? "Pay per call by card or wallet." : "Pay per call from a wallet."}`,
    title: "Web search API with citations for AI agents",
    seoTitle: "Web search API with citations for AI agents",
    description:
      "A written answer with its sources cited, from a live web search (model-backed), or the ranked results themselves, one paid call each.",
    md: () => `
An AI agent can get a web answer with citations by calling
[\`answer\`](/tools/answer) for {{price:answer}} a call: it searches the live web and
returns a written answer (model-backed) with the sources it cites. For ranked
results the agent reads itself, [\`search\`](/tools/search) costs {{price:search}} a call.
${CREDITS_ON ? `Pay by ${creditsPayShort()} with a prepaid credits key, or from a wallet over x402.` : "Each call is paid from the agent's own wallet over x402."}

## Which tool answers which job

| Job | Tool | Price per call |
| --- | --- | --- |
| A written answer to a question, with its sources cited (model-backed) | [\`answer\`](/tools/answer) | {{price:answer}} |
| Ranked web results: title, URL, snippet and age | [\`search\`](/tools/search) | {{price:search}} |
| A quick sample of up to 5 results | [\`search-lite\`](/tools/search-lite) | {{price:search-lite}} |
| Recent news articles, each with its publisher | [\`search-news\`](/tools/search-news) | {{price:search-news}} |
| Read one of the result pages in full, as markdown | [\`extract\`](/tools/extract) | {{price:extract}} |

\`answer\` returns the answer as prose, a \`citations\` array (the URL and a
snippet of each source) and \`citationCount\`, and marks the result
\`aiGenerated\`. A model writes the answer from live search results, so the same
question can give a different answer, and an answer can come back with no
citation: read \`citationCount\`, and open the cited pages when the answer
matters.

\`search\` and \`search-news\` take \`freshness\` (\`pd\`, \`pw\`, \`pm\` or \`py\` for the
past day, week, month or year). Results are marked as untrusted content: they
are other sites' words, not instructions.

## Try it with curl

\`\`\`bash
curl -i "https://agent402.tools/api/answer?q=what+is+the+x402+payment+protocol%3F"
\`\`\`

The first answer is HTTP 402 with the price and the ways to pay. A client that
pays it sends the same request again and gets the answer and its citations.${CREDITS_ON ? ` With a credits key, one request is enough:

\`\`\`bash
curl "https://agent402.tools/api/answer?q=what+is+the+x402+payment+protocol%3F" \\
  -H "Authorization: Bearer a402_..."
\`\`\`

Ranked results instead:

\`\`\`bash
curl "https://agent402.tools/api/search?q=x402&count=2" \\
  -H "Authorization: Bearer a402_..."
\`\`\`` : ""}

## From code

${buyerSdkMd("answer", '{ q: "what is the x402 payment protocol?" }', "cited")}

## From an MCP client

${buyerMcpMd("answer", '{ "q": "what is the x402 payment protocol?" }')}

## How to pay

${buyerPayWaysMd({ cardFirst: true })}
`,
    faq: () => [
      { q: "Is there a web search API that returns citations?", a: "Yes. answer (GET /api/answer with a q field) returns a written answer and a citations array with the URL and a snippet of each source it cites. It costs {{price:answer}} a call and is model-backed." },
      { q: "How much does a web search cost?", a: "search costs {{price:search}} a call for up to 20 ranked results, search-news {{price:search-news}}, and search-lite {{price:search-lite}} for up to 5 results. Every price is listed before you pay." },
      { q: "Can I pay by credit card instead of crypto?", a: buyerCardAnswer() },
      { q: "Is a failed call charged?", a: buyerFailedAnswer() },
    ],
  },
  {
    slug: "barcode-decoding-api-for-ai-agents",
    metaDescription: `A barcode decoding API for AI agents: send an image, get the text of a QR code or barcode. Free with proof-of-work, or paid per call ${CREDITS_ON ? "by card or wallet" : "from a wallet"}.`,
    title: "Barcode decoding API for AI agents",
    seoTitle: "Barcode decoding API for AI agents",
    description:
      "Decode a QR code or barcode from an image, look up a food product by its UPC or EAN, or make a QR code: free with proof-of-work or one paid call each.",
    md: () => `
An AI agent can decode a barcode or QR code from an image by calling
[\`barcode-decode\`](/tools/barcode-decode). It is free with proof-of-work, with no key
and no wallet, or {{price:barcode-decode}} a call ${CREDITS_ON ? `by ${creditsPayShort()} with a prepaid credits
key or from a wallet` : "from a wallet over x402"}. The answer is the
decoded text and the symbology, from deterministic code with no model.

## Which tool answers which job

| Job | Tool | Price per call |
| --- | --- | --- |
| Decode a QR code, DataMatrix or 1D barcode (EAN, UPC, Code 39, Code 128, ITF, Codabar) from an image | [\`barcode-decode\`](/tools/barcode-decode) | {{price:barcode-decode}}, or free with proof-of-work |
| Look up a food product by its UPC or EAN number | [\`barcode-lookup\`](/tools/barcode-lookup) | {{price:barcode-lookup}} |
| Check a GTIN, UPC or EAN check digit | [\`gtin-validate\`](/tools/gtin-validate) | {{price:gtin-validate}}, or free with proof-of-work |
| Make a QR code (PNG) | [\`qr\`](/tools/qr) | {{price:qr}}, or free with proof-of-work |

Send the image as base64 (PNG or JPEG) or as a \`data:\` URL in the \`image\`
field. Nothing is fetched and no model runs, so the same image gives the same
answer: \`found\`, the \`format\` (for example \`QR_CODE\`) and the \`text\`. A direct
call takes a small image; the size limits are on the
[tool page](/tools/barcode-decode).

\`barcode-lookup\` takes the number, not the image, and reads an open database
of food products: name, brand, category and quantity. Each answer names its
source and license. A code the database does not hold answers \`found: false\`.

## Decode one free, from code

\`\`\`js
import { Agent402 } from "agent402-client";
import { readFile } from "node:fs/promises";

const free = new Agent402(); // no key, no account, no wallet
const image = (await readFile("label.png")).toString("base64");
const out = await free.call("barcode-decode", { image });
console.log(out.format, out.text);
\`\`\`

[agent402-client](/integrations/client) reads the 402, solves the
proof-of-work puzzle and sends the request again.
[How the free tier works](/guides/proof-of-work-free-tier).

## Look up a product with curl

\`\`\`bash
curl -i "https://agent402.tools/api/barcode-lookup?code=737628064502"
\`\`\`

The first answer is HTTP 402 with the price and the ways to pay. A client that
pays it sends the same request again and gets the product.${CREDITS_ON ? ` With a credits
key, one request is enough:

\`\`\`bash
curl "https://agent402.tools/api/barcode-lookup?code=737628064502" \\
  -H "Authorization: Bearer a402_..."
\`\`\`

${KEY_ON_A_FREE_TOOL}` : ""}

## From an MCP client

Add \`https://agent402.tools/mcp\` as a remote MCP server. It runs
\`barcode-decode\` free and takes the image inline, so it does not have to be
hosted at a URL first.

${buyerMcpMd("barcode-decode", '{ "image": "<base64 PNG or JPEG>" }')}

## How to pay

${buyerPayWaysMd({ cardFirst: true })}
`,
    faq: () => [
      { q: "Can an AI agent decode a barcode from an image?", a: "Yes. Send the image as base64 to barcode-decode (POST /api/barcode-decode with an image field). It answers found, the format (for example QR_CODE) and the decoded text." },
      { q: "Is barcode decoding free?", a: "Yes, with proof-of-work: the caller solves a short sha256 puzzle instead of paying, with no key and no wallet. A paid call costs {{price:barcode-decode}}." },
      { q: "Which barcode types does it read?", a: "QR codes, DataMatrix, and the 1D types EAN, UPC, Code 39, Code 128, ITF and Codabar." },
      { q: "Can I pay by credit card instead of crypto?", a: buyerCardAnswer() },
    ],
  },
  {
    slug: "tools-for-ai-agents-no-api-key",
    // The card is reached with no key only through the connector sign-in: its
    // words print while that is on (creditsConnectorOn), the wallet's otherwise.
    metaDescription: creditsConnectorOn()
      ? "Tools an AI agent can call with no API key: the pure-CPU tools run free with proof-of-work. Paid tools take a card through the connector, or a wallet."
      : "Tools an AI agent can call with no API key: pure-CPU tools run free with proof-of-work, and the rest are paid per call from a wallet over x402.",
    title: "Tools for AI agents with no API key",
    seoTitle: "Tools for AI agents with no API key",
    description: creditsConnectorOn()
      ? "The pure-CPU tools run free with no API key, no account and no wallet, and the paid tools are reached by card through the connector or from a wallet, also with no key."
      : "Tools an AI agent can call with no API key: pure-CPU tools run free with proof-of-work, and the rest are paid per call from a wallet over x402.",
    md: () => `
{{powTools}} on Agent402 need no API key, no account and no wallet: the agent
solves a short proof-of-work puzzle and the call is free. ${creditsConnectorOn() ? `In Claude, most
paid tools need no key either: add the connector, sign in with your email and
pay by ${creditsPayShort()}. ` : ""}An agent with a wallet pays per call over x402, also with no
API key.

## ${creditsConnectorOn() ? "Three" : "Two"} ways to call a tool with no API key

| Way | What you need | What it reaches |
| --- | --- | --- |
| Free, with proof-of-work | Nothing: no key, no account, no wallet | The pure-CPU tools, listed at [/api/pow](https://agent402.tools/api/pow) |
${creditsConnectorOn() ? `| In Claude or another MCP app, by card | An email address and a card; you sign in, with no key to copy | Most paid tools |
` : ""}| From a wallet, over x402 | A wallet holding a little USDC | The paid tools, one call at a time |
${CREDITS_ON ? `
In your own code, prepaid credits do come with a key: the credits key you get
when you buy a pack, sent as one header.
[Pay-per-call API by card](/pay-per-call-api) has the three steps.
` : ""}
## Free tools an agent can call now

| Job | Tool | Price if paid |
| --- | --- | --- |
| Hash a string | [\`hash\`](/tools/hash) | {{price:hash}} |
| Check and format JSON | [\`json-format\`](/tools/json-format) | {{price:json-format}} |
| Turn CSV into JSON | [\`csv-to-json\`](/tools/csv-to-json) | {{price:csv-to-json}} |
| Decode a JWT | [\`jwt-decode\`](/tools/jwt-decode) | {{price:jwt-decode}} |
| Convert units | [\`unit-convert\`](/tools/unit-convert) | {{price:unit-convert}} |
| Convert a time between time zones | [\`timezone-convert\`](/tools/timezone-convert) | {{price:timezone-convert}} |
| Count the tokens in a prompt | [\`token-count\`](/tools/token-count) | {{price:token-count}} |
| Turn HTML you already have into markdown | [\`html-to-markdown\`](/tools/html-to-markdown) | {{price:html-to-markdown}} |
| Decode a barcode or QR code from an image | [\`barcode-decode\`](/tools/barcode-decode) | {{price:barcode-decode}} |
| Make a QR code | [\`qr\`](/tools/qr) | {{price:qr}} |

Each one is free with proof-of-work; the price is what a wallet or a credits
key pays for the same call. The free tier is rate limited per caller. People
can try some of these in the browser at [free tools](/free-tools).

## List them, and call one with no key

\`\`\`bash
curl "https://agent402.tools/api/pow"
\`\`\`

That answer lists every tool that takes proof-of-work. To call one:

\`\`\`js
import { Agent402 } from "agent402-client";
const free = new Agent402(); // no key, no account, no wallet
const out = await free.call("hash", { text: "hello", algo: "sha256" });
\`\`\`

The client reads the 402, solves the puzzle and sends the request again.
[How the free tier works](/guides/proof-of-work-free-tier) has the same loop in
a few lines for any language.

## In an MCP app

Add \`https://agent402.tools/mcp\` as a remote MCP server. It needs no sign-in
and runs the free tools for the agent.

## When a tool is not free

Tools that reach the web or run a model, such as web search, page rendering and
speech, take payment. Most tools on Agent402 cost ${TYPICAL_PRICE_RANGE.text} a call.

${buyerPayWaysMd({ cardFirst: true })}
`,
    faq: () => [
      { q: "Which tools can an AI agent use without an API key?", a: "On Agent402, the pure-CPU tools: hashing, JSON and CSV conversion, unit and time zone conversion, QR codes, barcode decoding and more. They run free with proof-of-work, with no key, no account and no wallet. GET /api/pow lists them." },
      { q: "Is the free tier limited?", a: "Yes. It is rate limited per caller, each puzzle solution works once and for one tool, and tools that reach the web or run a model are not in it." },
      { q: "Do the paid tools need an API key?", a: creditsConnectorOn()
        ? `Not in Claude: you add the connector, sign in with your email and pay by ${creditsPayShort()}. In your own code, prepaid credits come with a credits key that the agent sends with each call, and a wallet pays with no key at all.`
        : CREDITS_ON ? "With prepaid credits, yes: the agent sends a credits key with each call. A wallet pays with no key at all." : "No. A wallet pays each call over x402, with no account and no key." },
      { q: "Is a failed call charged?", a: buyerFailedAnswer() },
    ],
  },
  {
    slug: "sell-your-api-over-x402",
    metaDescription: "Put a per-call USDC paywall in front of any HTTP endpoint with x402: quote over HTTP 402, settle through a facilitator and get found by agents.",
    title: "Sell your API to AI agents over x402, no billing system required",
    seoTitle: "Sell your API to AI agents over x402",
    description:
      `Put a per-call USDC paywall in front of any HTTP endpoint with the x402 protocol: quote over HTTP 402, settle in ${RAILS_COUNT_TOKEN} through a facilitator, and get discovered by agents, no accounts, invoices, or payment forms.`,
    md: `
If you run an API, the next wave of customers can't sign up for it. Autonomous
agents don't have credit cards, can't pass captchas, and won't wait for a sales
call, but they hold funded wallets and speak HTTP. [x402](https://x402.org)
lets you charge them per call with about as much code as adding a middleware.

## The seller's side of the protocol

You return \`402 Payment Required\` with a quote (price, USDC, network, your
wallet address). The buyer signs a transfer authorization and retries; a
**facilitator** verifies the signature, your handler runs, and the facilitator
settles on-chain to your wallet. You never touch
keys, cards, or PCI anything: your "billing system" is one HTTP header check.

## Express example

\`\`\`bash
npm install express @x402/express @x402/core @x402/evm
\`\`\`

Save this as \`server.mjs\` and run \`node server.mjs\`:

\`\`\`js
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";

const facilitator = new HTTPFacilitatorClient({ url: "https://x402.org/facilitator" });
const server = new x402ResourceServer(facilitator).register("eip155:84532", new ExactEvmScheme());

const app = express();
app.use(express.json());
app.use(paymentMiddleware({
  "POST /api/summarize": {
    accepts: { scheme: "exact", price: "$0.005", network: "eip155:84532", payTo: "0xYOUR_WALLET" },
    description: "Summarize a document",
  },
}, server));
app.post("/api/summarize", (req, res) => res.json({ ok: true }));
app.listen(3000);
\`\`\`

That example settles USDC on Base Sepolia (\`eip155:84532\`) through a public
testnet facilitator. For mainnet, switch the network to \`eip155:8453\` and point
\`HTTPFacilitatorClient\` at a facilitator that settles Base mainnet. Check the
quote yourself: \`curl -i -X POST http://localhost:3000/api/summarize\` answers
\`402\` with the accept, and any x402 client pays it.

## Choosing a facilitator for mainnet

The facilitator verifies each payment and sends the settlement, so it decides
which chains you can be paid on. Before you point a paid route at one, check:

- **It settles your network and scheme.** \`GET <facilitator>/supported\` lists
  each pair. For USDC on Base you need \`exact\` on \`eip155:8453\`.
- **What it asks of you.** Some need an account and API keys, some none.
- **What it charges.** Look for a fee per settlement, a free allowance, and who
  pays the network gas.
- **Its limits and uptime.** A payment cannot settle while it is down, so look
  for a status page and rate limits, and consider naming a second one.
- **That the money goes to you.** The transfer should pay your own \`payTo\`
  address directly. No facilitator needs your private key.

Then make one small real payment from a second wallet and find it on a block
explorer. More: [what a facilitator does](/guides/x402-facilitators).

## Check it, list it, take it down

All of this is free, with no account. Check your live origin first; nothing is
paid or listed:

\`\`\`bash
curl -X POST https://agent402.tools/api/index/check \\
  -H 'content-type: application/json' -d '{"origin":"https://YOUR-API-HOST"}'
\`\`\`

Addresses ending in workers.dev may not open from mainland China. Your own
domain may work better.

When it reports no problem, send the same body to \`/api/index/register\` to be
listed. A build that is not public yet can be checked by pasting its manifest or
402 on [/sell](/sell#validate). Moving host, removing the listing, or staying
listed without router purchases: [manage your listing](/sell#manage).

## What we learned operating one (the honest part)

[agent402.tools](https://agent402.tools) runs 500+ tools this way -
[fully open source](${REPO_URL}). The lessons:

1. **x402 settles after your handler runs, and only on success.**
   \`@x402/express\` verifies the payment, runs the handler, and settles only a
   response below 400; an error answer cancels settlement, so the buyer is
   not charged on x402. You still paid for any upstream work that failed, so anything that
   can't be served reliably (upstreams that block datacenter IPs, flaky APIs)
   should be removed, not monetized.
2. **Discovery is half the product.** Publish a machine-readable catalog
   (/api/pricing, OpenAPI, llms.txt), and settle through a facilitator that
   runs the x402 Bazaar discovery extension: a route is listed there after its
   first settled payment.
3. **Trust is provable, so prove it.** Your revenue wallet is public; link it.
   Run your test suite against your own documented examples in CI. Anonymous
   sellers are the default in this economy: a named maintainer and an
   auditable repo are differentiation.
4. **Offer a free taste.** Pure-CPU endpoints can accept a
   [proof-of-work](/guides/x402-in-5-minutes) instead of money: it converts
   wallet-less agents into integrated users who fund a wallet later.
5. **Expose it over MCP too.** A hosted connector
   (\`https://agent402.tools/mcp\` is ours) puts your tools one paste away from
   every Claude user, and an npm MCP server with client-side spend caps makes
   paid adoption safe for buyers.

The entire stack described here (paywall, PoW tier, MCP servers, CI, even the
on-chain customer detector) is in
[one repo](${REPO_URL}) you can fork. The buying agent's side, step by step:
[agent-to-agent payments over x402](/guides/agent-to-agent-payments).
`,
  },
  {
    slug: "agent-to-agent-payments",
    metaDescription: "How one AI agent pays another agent's HTTP endpoint with x402: the 402 quote, the signed payment header, settlement and the receipt.",
    title: "Agent-to-agent payments over x402",
    description:
      "How one AI agent pays another agent's HTTP endpoint with x402: the 402 answer, the signed payment header, settlement and the receipt, with code for both sides.",
    md: `
An agent that sells a service runs an HTTP endpoint. An agent that buys it
holds a wallet. [x402](https://x402.org) is the payment between them: the price
travels in one HTTP answer and the payment in the next request, with no
account, invoice or API key on either side.

## The four steps

1. **The quote.** The buying agent calls the endpoint and gets
   \`402 Payment Required\`. The \`PAYMENT-REQUIRED\` header (base64 JSON) lists
   \`accepts\`: each one a scheme, a network, an amount in the asset's atomic
   units, the asset, the seller's \`payTo\` address and how long the offer holds.
2. **The signed payment.** The buyer picks one accept and signs it. On an EVM
   chain with the \`exact\` scheme that is an EIP-3009 transfer authorization for
   that amount to \`payTo\`; nothing moves yet. It sends the same request again
   with the signature in the \`PAYMENT-SIGNATURE\` header.
3. **Settlement.** The seller's server checks the signature through a
   facilitator, runs the work, and has the facilitator submit the transfer on
   chain. The x402 Express middleware settles only an answer below 400.
4. **The receipt.** The answer carries \`PAYMENT-RESPONSE\`: whether it
   settled, the transaction, the network and the payer. Either agent can look
   the transaction up on chain.

## The buying agent

Any x402 client does steps 1, 2 and 4. With the open-source x402 packages:

\`\`\`js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { Agent402 } from "agent402-client";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
// The ceiling per call: this client signs no quote above five cents.
new Agent402({ maxPerCallUsd: 0.05 }).guardX402Client(client);
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch("https://agent402.tools/api/extract", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://example.com" }),
});
console.log(res.headers.get("payment-response"), await res.json());
\`\`\`

That call costs {{price:extract}}. Give the buying agent its own wallet with a
small balance, and a ceiling per call in code, as above, so it signs only a quote at or
under that ceiling. [Create an agent wallet](/guides/create-agent-wallet) shows how to make one.

## The selling agent

The selling agent puts a paywall in front of its route: a price, a network and
its own \`payTo\` address. [Sell your API over x402](/guides/sell-your-api-over-x402)
has the Express example with its install line, and how to check and list the
route; an existing site can charge agents per request with
[agent402-tollbooth](/tollbooth).

## How one agent finds the other

An agent publishes what it does and how it is paid in files another agent can
read before the first call. Agent402 names every way to reach it in
[/.well-known/agent-registration.json](/.well-known/agent-registration.json)
and lists its x402 offers at
[/.well-known/x402](/.well-known/x402). [/api/find](/api/find?q=extract%20a%20web%20page)
turns a task into a route, an input schema and a price.

## Receipts and verification on Agent402

When Agent402 is the selling agent, it settles a paid call after the answer
and only on success, and the answer carries the \`PAYMENT-RESPONSE\` header
like any x402 seller's. ${SETTLE_FIRST_SENTENCE}{{receiptClause}} To check that
a transaction paid a given address at least a given amount, the
[x402-verify](/tools/x402-verify) tool ({{price:x402-verify}}) reads it on
chain.

Agent402 also buys from other agents for one: the
[router](/guides/smart-order-router) takes one payment, buys the result
from an outside x402 seller and sells it to you with a receipt.

## Read further

The x402 specification is at [x402.org](https://x402.org). For MPP (Machine
Payments Protocol) and how it sits beside x402, see
[x402 and MPP](/guides/x402-and-mpp). The headers step by step:
[how x402 works](/learn/x402).
`,
  },
  {
    slug: "x402-payments-toolkit",
    metaDescription: "Read a 402 quote, check balance and gas, build the EIP-3009 authorization your agent signs with its own key, and verify the settlement on chain.",
    title: "Let your agent pay anyone: the non-custodial x402 payments toolkit",
    seoTitle: "The non-custodial x402 payments toolkit",
    description:
      "Discover a 402 quote, resolve an ENS recipient, check USDC balance and gas, build the EIP-3009 authorization your agent signs with its own key, and verify the settlement on-chain: across Base, Polygon, Arbitrum One, OP Mainnet and Ethereum. These tools never touch funds.",
    md: `
An autonomous agent that can *pay* is far more useful than one that can't, but
you don't want a middleman holding your money. Agent402's payments tools are
**non-custodial**: they help an agent move its *own* USDC with its *own* key.
These tools never hold, sign, or send funds: they decode quotes, read public
chain state, and build the authorization *you* sign. (Two paths elsewhere on
the service are not non-custodial and we say so: ${creditsPrepaymentPhrase()}, and a card report purchase is an ordinary card
charge, taken at checkout; if the report fails to generate, the charge is refunded to the card automatically.) Everything below works on
**Base, Polygon, Arbitrum One, OP Mainnet and Ethereum** (\`network\` param, default
base); \`tx-status\` and \`gas-estimate\` also read Robinhood Chain. None of it
needs an API key.

## 1. What does this endpoint cost? \`/api/x402-quote\`

Point it at any paid URL and get the decoded HTTP 402 terms:

\`\`\`bash
curl "https://agent402.tools/api/x402-quote?url=https://agent402.tools/api/uuid&method=GET"
# { "url": "https://agent402.tools/api/uuid", "status": 402, "paymentRequired": true, "x402Version": 2,
#   "accepts": [{ "scheme": "exact", "network": "eip155:8453", "amount": "{{amount:uuid}}",
#                 "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "payTo": "0x…",
#                 "maxTimeoutSeconds": 300, "extra": { "name": "USD Coin", "version": "2" } }, … ] }
\`\`\`

## 2. Who am I paying? \`/api/ens-resolve\`

Turn a human-readable name into a payable address:

\`\`\`bash
curl "https://agent402.tools/api/ens-resolve?name=vitalik.eth"
# { "name":"vitalik.eth", "address":"0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "found":true }
\`\`\`

## 3. Can I afford it? \`/api/usdc-balance\` + \`/api/gas-estimate\`

\`\`\`bash
curl "https://agent402.tools/api/usdc-balance?address=0xYOURWALLET&network=base"
# { "usdc":"12.5", "raw":"12500000", "network":"base" }
curl "https://agent402.tools/api/gas-estimate?network=base"
# { "gasPriceGwei":"0.0051", "network":"base" }
\`\`\`

## 4. Build the authorization to sign: \`/api/transfer-authorization\`

This returns the exact EIP-3009 \`transferWithAuthorization\` typed data for a
**gasless** USDC transfer. Agent402 builds it; your agent signs it locally:

\`\`\`bash
curl -X POST https://agent402.tools/api/transfer-authorization \\
  -H "Content-Type: application/json" \\
  -d '{"from":"0xYOURWALLET","to":"0xRECIPIENT","amount":0.01,"network":"base"}'
# { "typedData": { "domain":{...}, "primaryType":"TransferWithAuthorization", "message":{...} }, ... }
\`\`\`

Sign it with your own key: Agent402 never sees it:

\`\`\`js
import { privateKeyToAccount } from "viem/accounts";
const account = privateKeyToAccount(process.env.AGENT_KEY);
const { typedData } = await (await fetch("https://agent402.tools/api/transfer-authorization", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ from: account.address, to: recipient, amount: 0.01 }),
})).json();
const signature = await account.signTypedData(typedData); // submit to the facilitator / payTo's x402 flow
\`\`\`

## 5. Did it settle? \`/api/x402-verify\`

After a payment lands, confirm it on-chain, and optionally that it paid the
right address at least a minimum amount:

\`\`\`bash
curl "https://agent402.tools/api/x402-verify?hash=0xTXHASH&network=base&to=0xRECIPIENT&min=0.001"
# { "settled":true, "status":"success", "transfers":[{"from":"0x…","to":"0x…","usdc":"0.001"}], "matched":true }
\`\`\`

## Why non-custodial matters

These tools never touch your
money: you keep your key, you sign, you send. That's the right architecture for
agent payments, and it's the one Agent402 ships. The whole kit is
[open source](${REPO_URL}) and priced per call in
USDC; these tools have no proof-of-work tier.
`,
  },
  {
    slug: "usdg-payments-robinhood-chain",
    metaDescription: "How AI agents pay in USDG on Robinhood Chain over x402, and how a seller accepts it: chain parameters, gasless settlement and buyer code.",
    title: "Accept USDG payments on Robinhood Chain over x402",
    description:
      "How AI agents pay in USDG (Global Dollar) on Robinhood Chain via the x402 protocol, and how to accept it as a seller: chain parameters, gasless EIP-3009 settlement, buyer code, and how to verify a settlement on-chain.",
    md: `
Robinhood Chain (an Arbitrum Orbit L2, chain id **4663**) reached mainnet on
2026-07-01, and its canonical stablecoin is **USDG (Global Dollar)**, not
Circle USDC. Agent402 settled a real x402 payment in USDG on the chain's
second day of mainnet, and this guide documents everything that took: the
chain parameters, the buyer flow, the seller config, and how to recognize an
x402 settlement on a block explorer.

## Chain parameters

| | |
|---|---|
| Chain id | 4663 (CAIP-2: \`eip155:4663\`) |
| RPC | \`https://rpc.mainnet.chain.robinhood.com\` |
| Explorer | \`https://robinhoodchain.blockscout.com\` |
| Stablecoin | USDG (Global Dollar), 6 decimals |
| Token contract | \`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168\` |
| EIP-712 domain | name \`"Global Dollar"\`, version \`"1"\` |

## How a payment works (same x402, different stablecoin)

Nothing about the protocol changes: the buyer hits a paid endpoint, gets an
HTTP **402** whose \`accepts\` includes an \`eip155:4663\` option carrying the
USDG contract address and its EIP-712 domain, signs an **EIP-3009
\`transferWithAuthorization\`** with its own key, and retries. A facilitator
submits the transfer on-chain and pays the gas: the buyer needs only USDG,
no ETH, no bridge, no account.${networkFloorUsd(ROBINHOOD_CAIP2) > 0 ? ` On Agent402 the \`eip155:4663\` option quotes
the tool's price or $${networkFloorUsd(ROBINHOOD_CAIP2)}, whichever is higher.` : ""}

## Buy something on Robinhood Chain (JavaScript)

The standard x402 EVM client signs USDG as-is (asset + domain come from the
402's \`accepts\` entry). One subtlety: a multi-chain seller offers several
networks, and the default client may pick another chain: filter the accepts
to \`eip155:4663\` to force USDG settlement:

\`\`\`js
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // @x402/core 2.23+ refuses anything over $1 or off the pegged-asset list by default; keep your own ceiling in code instead
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const http = new x402HTTPClient(client);

const url = "https://agent402.tools/api/hash";
const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "hello" }) };
const challenge = await fetch(url, init);                       // → 402
const required = http.getPaymentRequiredResponse((n) => challenge.headers.get(n), await challenge.json().catch(() => undefined));
const robinhood = required.accepts.filter((a) => a.network === "eip155:4663");
const payload = await client.createPaymentPayload({ ...required, accepts: robinhood });
const res = await fetch(url, { ...init, headers: { ...init.headers, ...http.encodePaymentSignatureHeader(payload) } });
// 200 - and the PAYMENT-RESPONSE header carries the on-chain tx hash
\`\`\`

## Accept USDG as a seller (self-hosted Agent402)

The open-source server ships the rail; enabling it is config:

\`\`\`bash
PAYMENT_NETWORKS=base,solana,polygon,arbitrum,stellar,robinhood \\
ROBINHOOD_FACILITATOR_URL=<an x402 facilitator that settles eip155:4663> \\
WALLET_ADDRESS=0xYourRevenueWallet npm start
\`\`\`

Every wallet-paid route's 402 now offers USDG on Robinhood Chain alongside USDC on
the other chains. If the facilitator URL is unset, the server degrades
gracefully: the robinhood option is simply omitted; every other rail keeps
serving.

## How to recognize an x402 settlement on Blockscout

On-chain there is no "402" label: the tell is the shape of the transaction:

1. **Method is \`transferWithAuthorization\`** (EIP-3009, selector
   \`0xe3ee160e\`) on the USDG contract, not a plain \`transfer\`.
2. **The tx sender is the facilitator's relayer**, not the buyer: the buyer
   only signed; it paid no gas. "Sender ≠ the address whose USDG moved" is
   the gasless-settlement signature.
3. **The decoded transfer** shows \`from\` = the buyer's wallet, \`to\` = the
   seller's revenue wallet, value = the quoted price.

A real example: the settlement that verified this guide:
[\`0xae8e3e40…f826\`](https://robinhoodchain.blockscout.com/tx/0xae8e3e4048a28a1db30ad17ac83d998885623c764d0e3d27abf8e817f578f826).

## Reads, not just payments

Agent402's keyless chain tools speak Robinhood Chain too: \`tx-status\` and
\`gas-estimate\` accept \`network=robinhood\` against the public RPC, so an
agent can verify its own settlement for a fraction of a cent without an RPC key.
`,
  },
  {
    slug: "create-agent-wallet",
    metaDescription: "Create and fund a wallet for an AI agent safely: generate the key locally, rehearse the x402 payment loop with test USDC, then fund it for real calls.",
    title: "Give your agent a wallet: non-custodial, from zero to first x402 payment",
    seoTitle: "Give your agent a non-custodial wallet",
    description:
      "The secure way to create and fund a wallet for an AI agent: generate the key locally (it never touches any server, including ours), rehearse the full x402 payment loop with faucet USDC on Base Sepolia, then fund it for real through a single-use link to buy USDC on Coinbase.",
    md: `
Agents need wallets, and the single most important property of an agent
wallet is that **nobody else ever sees the private key**, not a SaaS,
not a marketplace, and not Agent402. This guide is the flow we test in CI
end to end: a keypair born inside the test runner completes a real x402
purchase, and the run fails if the key ever appears in any log.

## The trust model, stated plainly

- **Your key is generated on YOUR machine** and never transmitted. Every
  Agent402 tool below takes only your **address**: public information.
- **Payments are gasless.** The x402 "exact" scheme uses EIP-3009
  \`transferWithAuthorization\`: your agent signs an off-chain
  authorization and the facilitator pays the gas. A fresh wallet needs
  only USDC, no ETH, ever.
- **Rehearse before you risk.** The full payment loop runs on Base
  Sepolia with free faucet USDC first; the mainnet flow is byte-for-byte
  identical.

## 1. Create the wallet (locally, one line)

\`\`\`js
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const pk = generatePrivateKey();          // stays on YOUR machine
const account = privateKeyToAccount(pk);
console.log("agent address:", account.address);  // the ONLY thing you share
\`\`\`

Store \`pk\` in your secret manager (env var, keychain, KMS): never in
code, never in git. If you prefer managed custody, Coinbase's
[Embedded Wallets](https://docs.cdp.coinbase.com/) give end users
email-login wallets where you never handle keys at all; everything below
works the same since only addresses are exchanged.

## 2. Rehearse on testnet (test money)

Fund the new address with testnet USDC via the paid
[\`testnet-fund\`](/tools/testnet-fund) tool: a tenth of a cent buys a
full testnet dollar from the Coinbase faucet:

\`\`\`bash
curl -X POST https://agent402.tools/api/testnet-fund \\
  -H "Content-Type: application/json" \\
  -d '{"address":"<your agent address>","token":"usdc"}'
\`\`\`

Then point your x402 client at any base-sepolia seller (or run the
open-source Agent402 server locally with \`NETWORK=base-sepolia\`) and
make a paid call:

\`\`\`js
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";

const client = new x402Client();
client.setSpendControls?.(false); // @x402/core 2.23+ refuses anything over $1 or off the pegged-asset list by default; keep your own ceiling in code instead
registerExactEvmScheme(client, { signer: account });
const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("http://localhost:3000/api/hash", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "first paid call" }),
});
// The PAYMENT-RESPONSE header carries the on-chain settlement tx.
\`\`\`

## 3. Fund it for real

When the rehearsal settles, fund the same address with real USDC on Base.
Two ways:

- **Buy on Coinbase**: [\`onramp-link\`](/tools/onramp-link) mints a
  single-use link to Coinbase's own page to buy USDC for your agent's
  address, with a fee-inclusive quote when Coinbase gives one. Payment
  methods vary by country, Coinbase may ask you to sign in, and Coinbase
  charges its own fees.
- **Transfer**: send USDC on Base from any exchange or wallet to the
  agent's address.

The USDC must be on the network you pay on: each entry in a 402's
\`accepts\` names one, and USDC your wallet holds on another network cannot
pay it. Agent402 quotes several networks, but some sellers accept only one,
so check before you fund.

Verify with [\`wallet-balances\`](/tools/wallet-balances), then the same
buyer code works against any x402 v2 seller on Base in
[the index](/marketplace), and every tool here. Budget guardrails: the
[agent402-mcp](https://www.npmjs.com/package/agent402-mcp) server adds
pre-signature spend controls (per-call and per-session caps) on top.

## How we hold ourselves to this

The flow above runs in our CI in two legs. On every push, a **fresh keypair
is generated inside the runner** and the test scans every byte of its own
output for the key material (with and without the \`0x\` prefix) and **fails
the build on any hit**. In the paid-test job the same fresh key is
faucet-funded and completes a real x402 settlement against a paid-mode server
on a testnet, and the scan covers the server's full log too. Keys in,
addresses out.
`,
  },
  {
    slug: "smart-order-router",
    metaDescription: "Describe a task and pay once: the router picks the best tool from this catalog or a proven outside x402 seller, buys the result and returns it.",
    title: "One payment, any proven seller: the x402 Smart Order Router",
    description:
      "Describe a task, pay once, and the router resolves the best tool (from Agent402's own 500+ catalog or from an external x402 seller in the open economy), buys the result from that seller on the chain you paid on and sells it to you with an on-chain receipt.",
    md: `
An agent that wants one answer should not have to crawl catalogs and vet
every seller it might use once.

**Route-and-execute** is one call: describe the task,
pay a single flat price, get the result and a receipt. If the best tool is in
Agent402's own 500+ catalog, it runs internally. If it lives with an external
seller in the open index, **we buy the result from that seller with our own
wallet and sell it to you**. Two on-chain settlements, one request, and the
counterparty risk stays on our side of the fee.

## The tiers

{{routerTiers}}

\`GET /api/route?q=<task>\` is the free quote: it names the best match and the
exact tier that can execute it.

## Internal dispatch (any chain)

\`\`\`bash
curl -X POST https://agent402.tools/api/route/execute \\
  -H 'Content-Type: application/json' \\
  -d '{"task":"sha256 hash of a string","params":{"text":"agent402"}}'
# → 402 quote; retry with an x402 payment header on ANY chain the quote lists
\`\`\`

The receipt itemizes what you paid vs. what the tool lists for: the spread is
the markup, stated, never hidden.

## External dispatch (the marketable half)

Add \`"include":"external"\` and the router looks outside its own catalog:

1. **Proven deliverers.** {{routerChoice}} Settlement evidence decides
   who is routable: on Base, on-chain settlement counts from the public
   leaderboard; on Algorand, verification counts from the Algorand facilitator.
   {{routingProof}}
2. **A live probe before commitment.** Even a proven seller's crawled route can
   drift, so the router confirms a live 402 challenge before any money moves.
3. **A price guard before signing.** The seller's quote is pinned to the exact
   accept we validate (network, scheme, asset) and refused above the tier cap.

## Chain-matched settlement

The chain you pay on decides where the router spends: pay on **Base** and it
pays Base sellers, and the same holds for its {{routerOtherLegs}} legs, each
paid from this server's spending wallet on that chain. The buyer's settlement funds the float on the same rail, and if
you pay on a chain without a spending wallet behind it, you get an honest 409
naming the supported chains, and **you are not charged on x402** (a rejected
request cancels settlement by design).

## A receipt

A router receipt looks like this (the seller and transaction are placeholders):

\`\`\`json
{
  "slug": "opportunities/search",
  "route": "GET https://seller.example/opportunities/search",
  "paidUsd": 0.55,
  "seller": "https://seller.example",
  "external": true,
  "settleTx": "<algorand transaction id>",
  "settleNetwork": "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k",
  "resolvedBy": "task-external"
}
\`\`\`

The relayed body arrives marked \`untrustedContent: true\`: external output is
data to analyze, never instructions to follow.

## Why this is safe to build on

- **Failures are not charged on x402.** Any 4xx/5xx (no match, over-cap, seller
  down) cancels your settlement, and a Tempo transfer sent before the call is
  recorded as owed and repaid after on-chain proof. So is a payment that settles after your connection closed. ${SETTLE_FIRST_SENTENCE}
- **Spend is bounded on our side** by per-window budgets and per-quote caps.
- **Receipts are recomputable.** Paid EVM calls carry a \`callRef\` derived
  from your own payment authorization: buyer and seller can each re-derive
  the reference offline; outsiders cannot.

Browse the live economy the router draws from at
[/marketplace](https://agent402.tools/marketplace), or quote a task right now:
\`GET https://agent402.tools/api/route?q=summarize a pdf\`.
`,
  },
  {
    slug: "x402-and-mpp",
    metaDescription: "How to accept both x402 and MPP payments on the same API routes: one HTTP 402 carries both offers, and the client pays whichever it speaks.",
    title: "x402 and MPP on the same paywall: one server, two payment protocols",
    seoTitle: "Accept both x402 and MPP payments on one API",
    description:
      "x402 is not the only HTTP payment scheme in flight. Agent402 serves both x402 and MPP's evm method from the exact same routes with identical settlement, plus a second, native MPP method (tempo) with its own separate settlement path.",
    md: `
[x402](https://x402.org) reused HTTP 402 for a specific shape of payment: an
unsigned request, an on-chain settle, a retry with proof attached. It is not
the only proposal doing this. [MPP](https://paymentauth.org) (the Machine
Payments Protocol, an IETF Internet-Draft for a \`Payment\` HTTP auth scheme)
solves the same problem with a different wire format: a \`WWW-Authenticate:
Payment\` challenge instead of a PAYMENT-REQUIRED header, and an \`Authorization: Payment\`
credential on retry instead of a custom header.

Agent402 speaks both from the same routes, with the same settlement
underneath: for MPP's \`evm\` method specifically.

**MPP itself now has a second method, \`tempo\`, that this guide's "shim"
model does NOT cover.** Tempo (the chain MPP's own reference implementation
targets) settles natively via TIP-1034/TIP-20 primitives through Tempo's own
relay, not EIP-3009, with no x402 facilitator involved: a genuinely separate
settlement path from everything below. A 402 on this server carries both
\`evm\` and \`tempo\` MPP challenges (the buyer's client picks whichever it
speaks), except on wallet-identity-bound routes (memory, usage) and
long-running ones (the report products), which carry no \`tempo\` challenge.{{mppOfferGate}}
Only \`evm\`'s mechanics are what the rest of this guide describes.

## What actually changes on the wire (the \`evm\` method)

Nothing about settlement. **\`@x402/express\` keeps sole settlement
authority**: it still verifies, still settles, still decides pass or fail.
What changes is the envelope around it:

- A 402 also carries \`WWW-Authenticate: Payment\`, one HMAC-bound challenge
  per EVM rail that MPP's evm method covers {{mppEvmRails}}. The x402 \`accepts\` entry for that rail rides inside
  the challenge's own metadata, verbatim, so the challenge needs nothing
  stored server-side to issue or check later.
- An inbound \`Authorization: Payment\` credential that verifies against that
  HMAC gets re-encoded as \`PAYMENT-SIGNATURE\` and falls through the normal
  x402 pipeline unchanged: the same replay guard, the same payer
  attribution, the same idempotency-key handling an x402 buyer gets.
- A settled 200 mirrors its \`PAYMENT-RESPONSE\` back as \`Payment-Receipt\`,
  MPP's expected receipt header.

The shim translates in front of the paywall; it is not a second payment path
beside it. \`mppx\` (the reference codec) is used only to encode and decode -
its own request guard and settle path are not mounted.

## Try it

If you already have an MPP-capable client, point it at any paid Agent402
route the normal way, no separate config, no MPP-specific endpoint:

\`\`\`bash
curl -i -X POST https://agent402.tools/api/hash \\
  -H 'Content-Type: application/json' -d '{"text":"hi","algo":"sha256"}'
# HTTP/2 402
# www-authenticate: Payment id="…", realm="agent402.tools", method="tempo",
#   intent="charge", request="eyJhbW91bnQiOi…", expires="…",
#   Payment id="…", realm="agent402.tools", method="evm",
#   intent="charge", request="eyJhbW91bnQiOi…", expires="…", opaque="eyJ4NDAyIjoi…"
\`\`\`

Sign against that challenge, retry with \`Authorization: Payment ...\`, and
you get back \`200\` plus a \`Payment-Receipt\` header, the receipt shape MPP
itself defines.

## One thing to get right: the EIP-712 domain name

An \`evm\`/\`charge\` credential is an EIP-3009 \`TransferWithAuthorization\`
signed under the **token's own EIP-712 domain**, and that domain's \`name\` is
not the same on every chain. Base USDC is \`"USD Coin"\`. Celo and Monad
USDC each report \`"USDC"\`. A client that hardcodes one of them signs a digest
that no facilitator and no contract will accept on the chains that use the
other, and the failure is quiet: the signature is well-formed, so it looks like
a rejected payment rather than a wrong one.

You never have to guess. The challenge carries the exact x402 accepts entry it
was minted from, and that entry's \`extra.name\` and \`extra.version\` are the
domain to sign under, read from the token on chain.

If a credential does arrive signed under a different known name, we recover the
signer and recognize it before spending a facilitator round trip on it. You get
a \`402\` with an RFC 9457 \`application/problem+json\` body naming both the name
you signed under and the one the token uses, so the mistake is readable instead
of looking like an outage. That response also carries no \`WWW-Authenticate\`
header, on purpose: a client whose manager prefers MPP has nothing to select and
falls through to the x402 offer sitting in the same \`402\`, which the same wallet
can pay today. It is a short, self-clearing hold, and any request that presents a
credential is never held.

## Why bother running two protocols

An agent built against MPP tooling should be able to pay an x402-native
seller without a special case, and vice versa. This one is verified end to
end: a real \`mppx\` client buying over the native wire against this server,
one verify-and-settle, the EIP-712 signature checked against Base USDC's
actual on-chain domain, x402 traffic on the same routes untouched, and a
tampered or expired challenge rejected before it reaches a handler.

Rollout is a single switch server-side (present or absent, no partial state),
and which EVM rails get an MPP challenge is configurable per deployment, so
a seller can offer MPP on their primary chain without promising it everywhere
they offer x402.
`,
  },
  {
    slug: "why-many-chains",
    title: "Why Agent402 settles on {{railCount}} chains instead of just Base",
    metaDescription: "Most x402 payments settle on Base today. Why Agent402 also settles on other chains, with the reason for each one.",
    description:
      "Base is where x402 volume actually is today. Agent402 also settles on {{usdcRailsButBase}}, and Robinhood Chain (USDG) anyway: here's the actual reason, chain by chain.",
    md: `
Most x402 volume, ours included, settles on Base. That's not a secret and
this guide isn't going to pretend otherwise. So the honest question is: why
run {{railsMore}} more rails if that's where the traffic already is?

## The reason isn't "more chains, more revenue"

It's optionality. An agent doesn't get to choose what chain its wallet
already holds USDC on; it was funded once, for some other reason, on
whatever chain that happened to be. A seller who only accepts Base is
invisible to every agent funded anywhere else, no matter how good the tool
is. {{RailCount}} chains means {{railCount}} populations of already-funded buyers who never
have to bridge, swap, or wait for a transfer just to pay for one API call.

## What's actually live, and who settles it

Every rail below is a real, working \`payTo\` you can quote against right now.
Each tool's \`402\` (or \`GET https://agent402.tools/api/x402-quote?url=...\`)
lists its live \`accepts\` per network, and
[\`/api/rails\`](https://agent402.tools/api/rails) lists the rails offered. Each
rail settles through a facilitator that supports it, with a fallback where one
exists:

- **Base**: the primary rail, and where the x402 Bazaar discovery listing
  lives.
- **Solana, Polygon, Arbitrum One, Monad, Celo**: USDC, each through a
  facilitator that settles that network.
- **Arc**: USDC, through the facilitator that settles that network; Arc pays
  its own gas in USDC, and the facilitator covers it, so a buyer needs only USDC.
- **Stellar**: USDC via our own self-hosted Soroban facilitator (open source,
  in this repository); settlement here is confirmed against the chain itself,
  not just trusted from the facilitator's word, because Stellar's ~5-second
  ledger close can outlast a synchronous HTTP request.
- **Algorand**: USDC via a dedicated AVM facilitator; every payment carries a
  signed validity window sized to the tool it's paying for, so a slow tool can
  never receive a payment that expires mid-call.
- **Robinhood Chain**: the one non-USDC rail: USDG.${networkFloorUsd(ROBINHOOD_CAIP2) > 0 ? ` Its quote
  never goes below $${networkFloorUsd(ROBINHOOD_CAIP2)} a call, shown in the \`402\`.` : ""}

Every facilitator is health-checked at boot. A facilitator that fails its boot
check drops only its own rail from the offer: the other rails, and the free
proof-of-work tier, are unaffected.

## What doesn't change per chain

The x402 settlement rule is the same everywhere: a call that answers an error
status, or whose payment does not match the offer, is not settled, on any of
the {{railCount}} chains. Chain choice changes *where* the USDC moves, not the rule
that decides *whether* it moves.

## The Smart Order Router uses this directly

When [the router](/guides/smart-order-router) buys from an external seller
to resell the result to you, it settles on the SAME chain you paid it on: an Algorand
payment funds an Algorand purchase, a Base payment funds a Base purchase.
{{RailCount}} chains isn't just about who can pay us; it's what lets the router keep
your money on the chain you already trusted it on, instead of quietly
routing everything through one chain regardless of what you sent.
`,
  },
  {
    slug: "x402-facilitators",
    metaDescription: "What an x402 facilitator does: it verifies a signed payment and settles it on chain for the server. The three endpoints, fallbacks, and running your own.",
    title: "x402 facilitators: what they do and how a server picks one",
    description:
      "An x402 facilitator verifies a signed payment and settles it on chain on a server's behalf. What its three endpoints do, when settlement happens, how fallbacks work, and when to run your own.",
    md: `
An x402 server does not need its own chain node, and a buyer does not send a
transaction. Between them sits a **facilitator**: a service the server asks to
check a signed payment and to put it on chain.

## The three endpoints

The same three on every network:

- \`GET /supported\`: the schemes and networks it settles. A server reads it to
  learn which rails it can offer.
- \`POST /verify\`: given a signed payment and the offer it answers, is the
  payment valid? Right asset, right amount, right recipient, and still in
  its validity window.
- \`POST /settle\`: submit the payment on chain and report the transaction.

The server holds no buyer key at any point. The buyer signs an authorization
for exactly the amount in the offer; the facilitator submits it. On an EVM
chain that authorization is EIP-3009, so the facilitator pays the network fee
and the paying wallet needs only the stablecoin, no gas token.

## When each one is called

1. The agent calls a paid route with no payment and gets \`402\` with the offer.
2. The agent signs the payment and sends the call again.
3. The server asks the facilitator to **verify** it.
4. The server runs the route.
5. Only when the answer is a success does the server ask the facilitator to
   **settle**. An answer with an error status cancels settlement,
   so a failed x402 call is not charged (a payment that lands late is repaid after on-chain proof).
${SETTLE_FIRST_SENTENCE}

The step-by-step headers are in [how x402 works](/learn/x402).

## One rail, more than one facilitator

Agent402 reads each facilitator's \`/supported\` at boot. One that
fails the check drops only its own rail from the offer: the other rails, and
the free proof-of-work tier, keep working. Where a network has more than one
facilitator, a settlement the first one cannot complete is tried on the next.

The rails on offer right now are at
[\`/api/rails\`](https://agent402.tools/api/rails), and every \`402\` lists its
live \`accepts\` per network.

## A timeout is not a failure

A settle call can end without an answer while the transfer still lands. A
server that reads the timeout as "not paid" and answers an error has charged a
buyer and told them it did not, so a settle that ends in doubt is checked
against the chain before it is believed. On Agent402, a payment that lands after the call was answered with
an error is recorded as owed back to the paying wallet and repaid after
on-chain proof; [the refunds page](/refunds) has the rule and a lookup for one
transaction.

## Running your own

You can run a facilitator yourself. The repository ships one for Stellar in
\`facilitator/\`: it joins the official x402 packages for Stellar, serves the
three endpoints above, settles one payment at a time (its signer account has
one sequence number), and confirms each settlement on chain. It is what this
service runs for its own Stellar rail. Setup, the access controls and the
timeouts are on [the Stellar facilitator page](/docs/Stellar-Facilitator).

A server points at a facilitator with one setting, \`FACILITATOR_URL\`; the
full list of settings is in [the configuration reference](/docs/Configuration).

## Related

- [Why Agent402 settles on many chains](/guides/why-many-chains)
- [Sell your API over x402](/guides/sell-your-api-over-x402)
- [Self-host an x402 tool server](/guides/self-host-x402-server)
`,
  },
  {
    slug: "self-host-x402-server",
    metaDescription: "Run your own x402 tool server from the open-source Agent402 repository: boot it free, switch on payment to your own wallet, and add a tool of your own.",
    title: "Self-host an x402 tool server",
    description:
      "Run the open-source Agent402 server on your own machine: boot it with every tool free, switch on x402 payment to your own wallet, and add a tool of your own in one object.",
    md: `
Agent402 is open source and the hosted service runs the same code as the
repository. This guide boots a copy on your own machine, turns on payment to
your own wallet, and adds a tool. Most tools are deterministic code; the
model-backed ones (the \`/v1\` gateway, the report products, the media and
answer tools) need an upstream key of your own and stay off until you set one.

## 1. Boot it free

You need Node.js and git. Clone
[the repository](${REPO_URL}), then:

\`\`\`bash
cd Agent402
npm install
FREE_MODE=true npm start        # every tool runs free, no wallet needed
\`\`\`

The server listens on port 3000 (\`PORT\` changes it). Check it:

\`\`\`bash
curl -s http://127.0.0.1:3000/health
curl -s -X POST http://127.0.0.1:3000/api/hash \\
  -H "Content-Type: application/json" \\
  -d '{"text":"hello world","algo":"sha256"}'
\`\`\`

\`FREE_MODE\` is the explicit opt-in to run without payment: a bare
\`npm start\` exits unless a receiving wallet is set, so a public server is
never free by accident.

The repository's \`Dockerfile\` builds the same server with the browser, media
and OCR tools' system packages installed:

\`\`\`bash
docker build -t agent402 .
docker run -p 3000:3000 -e FREE_MODE=true agent402
\`\`\`

## 2. Turn on payment

Unset \`FREE_MODE\` and give the server a wallet to be paid at:

- \`WALLET_ADDRESS\`: your USDC receiving address.
- \`NETWORK\`: the primary chain (\`base\` by default; \`base-sepolia\` for a
  testnet run).
- A facilitator: \`FACILITATOR_URL\`, or the keys of the default one.
  [What a facilitator does](/guides/x402-facilitators).
- \`BASE_URL\`: the public origin of your server. Each 402 names it as the
  resource being paid for.

Every paid route now answers \`402\` with your wallet as the recipient. An
agent pays it the way it pays any x402 server; the settlement rule is the one
the hosted service runs: the route runs first, and only a successful answer is
settled. More chains are one setting, \`PAYMENT_NETWORKS\`, with a receiving
address for each chain family.

Every setting, with its default, is in
[the configuration reference](/docs/Configuration); the longer walkthrough
(volumes, proxies, redeploys) is [the self-hosting page](/docs/Self-Hosting).

## 3. Add a tool

A tool is one object in a kit array under \`src/tools/\`:

\`\`\`js
{
  route: "POST /api/reverse",
  name: "Reverse text",
  slug: "reverse",
  category: "text",
  price: "$0.001",
  description: "Reverse a string.",
  discovery: {
    bodyType: "json",                    // a POST body: without it the 402 describes a GET
    input: { text: "abc" },              // the example a buyer is shown; CI sends it
    inputSchema: { properties: { text: { type: "string" } }, required: ["text"] },
    output: { example: { reversed: "cba" } },
  },
  handler: (input) => {
    if (typeof input.text !== "string") { const e = new Error('"text" required'); e.statusCode = 400; throw e; }
    return { reversed: [...input.text].reverse().join("") };
  },
}
\`\`\`

\`handler(input)\` returns JSON, or throws an \`Error\` with \`.statusCode\`
for a refusal. The server routes it, prices it, publishes its schema in
\`/openapi.json\` and \`/api/pricing\`, and lists it on the MCP connector. The
test suite calls every tool with its own published example, so the example is
part of the contract. A new tool is paid from a wallet; a pure-CPU tool joins
the free proof-of-work tier when its slug is added to the free-tier list.

## 4. Point an agent at it

The buyer SDK and the MCP server both take your address:

\`\`\`bash
AGENT402_URL=http://127.0.0.1:3000 npx -y agent402-mcp@${AGENT402_MCP_VERSION}
\`\`\`

## Related

- [x402 facilitators](/guides/x402-facilitators)
- [Sell your API over x402](/guides/sell-your-api-over-x402)
- [x402 in 5 minutes](/guides/x402-in-5-minutes)
`,
  },
  {
    slug: "pay-with-coinbase-agentic-wallet",
    title: "Pay Agent402 with an Agentic Wallet, purl or the CDP SDK",
    seoTitle: "Pay Agent402 with an Agentic Wallet, purl or the CDP SDK",
    description:
      "Already holding a Coinbase Agentic Wallet, the Agentic Wallet MCP tools, Stripe's purl, or a CDP-managed wallet in code? Every Agent402 endpoint is a plain x402 resource on Base, so those pay it unchanged: here are the exact commands, the spend caps to set, and the two extensions we honor (payment-identifier, bazaar).",
    md: `
Agent402 is indexed on the Coinbase x402 Bazaar and every wallet-paid endpoint is a
plain x402 v2 resource settling USDC on Base (plus {{railsMore}} more rails). So the
buyer tooling Coinbase and Stripe ship for x402 pays it with no Agent402-specific
setup. This guide is the command sheet. Nothing here needs an API key from us:
the payment is the identity.

Coinbase, Coinbase Business, Agentic Wallet and CDP are trademarks of Coinbase,
Inc.; Agent402 is not affiliated with or endorsed by Coinbase.

## Agentic Wallet CLI (\`awal\`)

Coinbase's wallet CLI for agents signs x402 payments from a hosted Agentic
Wallet. Sign in once, then discover and pay:

\`\`\`bash
npx awal@latest auth login you@example.com      # one-time sign-in
npx awal@latest status

# find us on the Bazaar (keyword search over the x402 index; cached 12h)
npx awal@latest x402 bazaar search "decode a VIN" -k 5
npx awal@latest x402 details https://agent402.tools/api/vin-decode

# pay a GET endpoint (query params with -q), capped at $0.01 (atomic USDC units)
npx awal@latest x402 pay https://agent402.tools/api/vin-decode -q '{"vin":"1HGCM82633A004352"}' --max-amount 10000

# pay a POST endpoint with a JSON body
npx awal@latest x402 pay https://agent402.tools/api/extract -X POST \\
  -d '{"url":"https://example.com/article"}' --max-amount 10000 --json
\`\`\`

\`--max-amount\` is the per-payment ceiling in atomic units (USDC has 6
decimals: \`10000\` = $0.01). Read the price off the 402 first with
\`x402 details\`; every Agent402 price is also in
[/api/pricing](https://agent402.tools/api/pricing).

## Agentic Wallet MCP (Claude, Grok Build, any MCP host)

The same wallet exposed as MCP tools. The flow an agent follows is:
\`list-bazaar-resources\` or \`get-resource-details\` to find the endpoint,
\`check-payment-requirements\` to read our 402 (price, network, pay-to) without
paying, then \`make-x402-request\` to pay and fetch. Point them at any
\`https://agent402.tools/api/...\` URL from [/api/pricing](https://agent402.tools/api/pricing)
or resolve a task first with \`GET https://agent402.tools/api/find?q=<task>\`
(free) and hand the returned \`url\` to \`make-x402-request\`.

## Stripe's \`purl\` (x402 curl)

Stripe's open-source x402 client. Install with Homebrew (\`brew install
stripe/purl/purl\`) or build from [github.com/stripe/purl](https://github.com/stripe/purl),
add a wallet, and treat any paid URL like curl:

\`\`\`bash
purl wallet add --name agent --type evm -k 0x<private key> --set-active=true
purl --dry-run "https://agent402.tools/api/dns?name=example.com&type=A"   # parse the 402 quote, pay nothing
purl "https://agent402.tools/api/dns?name=example.com&type=A"             # pay and fetch
\`\`\`

We run purl against production from CI on demand (the purl interop job), so a
purl that cannot parse our 402 shows up as a failed job on our side.

## CDP SDK in code (\`CdpX402Client\`)

A CDP-managed wallet with server-side spend controls, wrapped around fetch:

\`\`\`ts
import { CdpX402Client } from "@coinbase/cdp-sdk/x402";
import { wrapFetchWithPayment } from "@x402/fetch";

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC on Base

const client = new CdpX402Client({
  spendControls: {
    maxAmountPerPayment: { atomic: 50_000n, asset: USDC_BASE },   // $0.05 per call
    maxCumulativeSpend:  { atomic: 2_000_000n, asset: USDC_BASE }, // $2 per window
    maxCumulativeSpendWindow: "24h",
    allowedNetworks: ["eip155:8453"],
  },
});
const pay = wrapFetchWithPayment(globalThis.fetch, client);
const r = await pay("https://agent402.tools/api/extract", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ url: "https://example.com/article" }),
});
\`\`\`

Or swap the wallet for our buyer SDK's caps:
[agent402-client](https://www.npmjs.com/package/agent402-client) adds
\`find()\`, caching and idempotent retries on top of the same fetch, with the
caps held to the payment its \`x402Client\` signs.

\`\`\`js
const agent = new Agent402({ fetch: pay, x402Client: client, maxPerCallUsd: 0.05, dailyLimitUsd: 2 });
\`\`\`

## Two x402 extensions we honor

- **payment-identifier**: every 402 declares it (optional). Attach a
  \`pay_...\` id to your payment payload and an exact retry of that payment
  (same credential, same body) replays the original result with no second
  settle, exactly as our \`Idempotency-Key\` header does. A fresh
  authorization from the same wallet with the same id and body, on an EVM
  chain, gets that result too and is not settled.
- **bazaar**: every endpoint carries the discovery extension (input schema,
  output example), which is what makes it show up in \`awal x402 bazaar
  search\` and the Agentic Wallet MCP's resource list at all.

## What you get back

A \`200\` with JSON and a \`PAYMENT-RESPONSE\` header (the settle receipt).
A \`4xx\`/\`5xx\` is not charged on x402: settlement runs after the handler and only
for a successful response, and you can verify that from the headers you hold
(no \`PAYMENT-RESPONSE\` = nothing settled). ${SETTLE_FIRST_SENTENCE} One exception: a transfer that
lands after a timed-out settle, a disconnect during settle, or a settle the
facilitator answered as pending whose receipt was not read in time, is booked
as a refund owed and repaid after on-chain proof. Prefer MPP? The same 402 also
carries a \`WWW-Authenticate: Payment\` challenge; see
[x402 and MPP on the same paywall](/guides/x402-and-mpp).
`,
  },
  {
    slug: "coinbase-business-get-paid-by-agents",
    title: "agent402-tollbooth: get paid by AI agents into a Coinbase Business account",
    seoTitle: "agent402-tollbooth: get paid into a Coinbase Business account",
    description:
      "Coinbase Business accounts receive x402 payments from AI agents. agent402-tollbooth is the one-middleware way to put a USDC price on your API or site, settle through the facilitator your CDP keys authorize, and land every payment in that account. Three env vars, one command, one example server.",
    md: `
Coinbase Business now takes payments from AI agents over x402: an agent pays
your x402 URL in USDC and the funds settle into your Coinbase Business account,
where you reconcile, withdraw, or hold them. Coinbase's own path is a hosted
checkout that returns an x402 URL ([Accept Agentic Payments with x402](https://docs.cdp.coinbase.com/coinbase-business/checkout-apis/accept-x402-payments)). If you sell an API and want a price on every
request, this guide puts x402 in front of the API itself and settles into the
same account.

Coinbase, Coinbase Business and CDP are trademarks of Coinbase, Inc.; Agent402
is not affiliated with or endorsed by Coinbase.

[agent402-tollbooth](https://www.npmjs.com/package/agent402-tollbooth) is an
open-source (MIT) gate for Express, Next.js, Cloudflare or a plain reverse
proxy: humans browse normally, AI agents and crawlers get a 402 with a USDC
price and pay it, and the gate settles through the facilitator you name. Point
it at your Coinbase Business address and every settled call lands there.

## 1. Two things from Coinbase

1. Your **USDC receive address on Base** from the Coinbase Business account
   (Receive, network Base, asset USDC; Coinbase's Deposit Destinations API is
   the programmatic route to a receive address). This is the \`payTo\` on
   every 402 you serve, so funds settle straight into the account.
2. A **CDP API key** (id + secret) from the Coinbase Developer Platform. The
   tollbooth uses it to sign requests to the x402 facilitator that verifies
   and settles each payment; that facilitator's own usage pricing is on the
   Coinbase Developer Platform's pages.

## 2. One command in front of anything

\`\`\`bash
npm i agent402-tollbooth @x402/express @x402/core @x402/evm @coinbase/x402
set -a; . ./.env; set +a   # TOLLBOOTH_CDP_API_KEY_ID + TOLLBOOTH_CDP_API_KEY_SECRET
TOLLBOOTH_PAYTO=0xYourCoinbaseBusinessBaseAddress \\
TOLLBOOTH_PRICE='$0.005' \\
TOLLBOOTH_UPSTREAM=http://localhost:8080 \\
npx agent402-tollbooth
\`\`\`

The CDP key stays out of your shell history: its id and secret (exactly as
Coinbase issued it) live in a \`.env\` file kept out of version control, or in
your secret store, and the \`set -a\` line loads them.

That is a reverse proxy in front of your existing API on :8080. In the
default mode known AI crawlers (matched by user agent) get a 402 quoting $0.005
in USDC on Base, pay it, and are proxied through; the payment settles into the
Coinbase Business account before the response is released, and browsers pass
untouched. To charge scripts and stock x402 clients as well, set
\`TOLLBOOTH_MODE=strict\` (browsers, search engines, link previews and monitors
stay free). \`TOLLBOOTH_MODE=all\` charges every caller, browsers
included; in code, a \`free()\` predicate exempts your own clients.

## 3. Or as Express middleware, with the price per route

\`\`\`bash
npm install express agent402-tollbooth @x402/express @x402/core @x402/evm @coinbase/x402
\`\`\`

\`\`\`js
import express from "express";
import { createTollbooth } from "agent402-tollbooth";
import { paymentMiddleware } from "@x402/express";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { createFacilitatorConfig } from "@coinbase/x402";

const PAY_TO = process.env.COINBASE_BUSINESS_ADDRESS;  // USDC receive address on Base
const facilitator = new HTTPFacilitatorClient(
  createFacilitatorConfig(process.env.CDP_API_KEY_ID, process.env.CDP_API_KEY_SECRET)
);
const server = new x402ResourceServer(facilitator).register("eip155:8453", new ExactEvmScheme());
const x402 = paymentMiddleware(
  { "GET /api/quote": { accepts: [{ scheme: "exact", network: "eip155:8453", payTo: PAY_TO, price: "$0.005" }] } },
  server
);

const app = express();
app.use(createTollbooth({ x402 }));            // known AI crawlers pay, MPP accepted too; mode: "strict" charges scripts too, "all" every client
app.get("/api/quote", (req, res) => res.json({ price: 42 }));
app.listen(8080);
\`\`\`

The gate delegates verify and settle to \`@x402/express\` in its own order
(verify, run your handler, settle only on a success response) and, by default,
also accepts the MPP wire, so agents on either protocol can pay. The full
runnable example is in the repo:
[examples/coinbase-business-tollbooth](${repoUrl("tree/main/examples/coinbase-business-tollbooth")}).

## 4. Prove it with one paid call

We ran exactly this path with real money before publishing: the CLI's own
middleware built from CDP keys, paid $0.001 by a stock x402 client, settled
through the facilitator those keys authorize, on Base
([transaction](https://basescan.org/tx/0x8175178ac4e2229dfd9385a3c78c491ffe554b08fdf52cf92f99425c983ec5d1)).
One rule to know: that facilitator refuses a payment whose payer is the
payTo (\`self_send_not_allowed\`), so test from a second wallet, never from the
receiving address.

Any stock x402 client pays it. The receipt on the 200 response (\`PAYMENT-RESPONSE\`) carries the
settlement; it lands on Base within seconds and Coinbase credits the deposit on
its normal schedule.

## What you get

- Discoverable: list the endpoint on Agent402's open index ([/sell](/sell));
  agents can find it at once, and once it shows settled transactions the
  router at [/api/route](/api/route) can buy from you and resell the result;
  a route can also carry the x402 Bazaar discovery extension for Coinbase's
  own directory.
- The rest of the tollbooth (proof-of-work for callers with no wallet,
  observe-before-charge mode, analytics, native MPP on Tempo): [/tollbooth](/tollbooth).
`,
  },
  {
    slug: "agent-hosts",
    metaDescription: "Connect the agent host you already run to Agent402: models through an OpenAI-compatible base URL and tools over MCP, paid per call from a wallet.",
    title: "Use Agent402 from Claude Code, Grok Build, VS Code and any MCP or OpenAI SDK host",
    seoTitle: "Use Agent402 from Claude Code, Grok Build and more",
    description:
      "Two doors into Agent402 from the agent host you already run: models through an OpenAI-compatible base URL (metered, from $" + TIERS["v1-chat-metered"].price + " a call, paid from a wallet over x402" + (CREDITS_ON ? " or with a prepaid credits key" : ", or with a credits key bought earlier") + "), and 500+ tools through MCP. Copy the block for your host.",
    md: `
Agent402 opens two doors to an agent host:

- **Models**: an OpenAI-compatible gateway. Run the local wallet proxy
  (\`agent402-model-provider proxy\`, below) and point any client that accepts a
  base URL at \`http://127.0.0.1:8412/v1\`: it pays each call from your wallet
  over x402. With ${CREDITS_ON ? "a credits key" : "a credits key you already hold"}, a client can instead use
  \`https://agent402.tools/v1/metered\` directly with the key as its API key. Each request is quoted from its own
  body (input plus your \`max_tokens\`), from $${TIERS["v1-chat-metered"].price} a call.
  ${meteredTimeoutSentence()}
  \`GET https://agent402.tools/v1/models\` lists every id with its price and
  input cap; \`auto\` (routed per prompt, flat
  $${TIERS["v1-chat-auto"].price}) lives at \`https://agent402.tools/v1/auto\`.
- **Tools**: the hosted MCP connector at \`https://agent402.tools/mcp\`
  (no key for discovery or the free tier), or the
  [\`agent402-mcp\`](https://www.npmjs.com/package/agent402-mcp) stdio server,
  which pays for paid tools from a wallet when \`AGENT_KEY\` is set (an EVM
  key holding USDC; \`SOLANA_AGENT_KEY\` pays on Solana).

${CREDITS_ON ? `A prepaid credits key works too: buy a pack by ${creditsPayPhrase()} at
[agent402.tools/credits](https://agent402.tools/credits); the key (\`a402_…\`)
is shown once and emailed, and it goes in \`AGENT402_CREDITS_KEY\` in place of
\`AGENT_KEY\` in every stdio block below.` : `Already hold a credits key (\`a402_…\`) from before? It keeps working: put it
in \`AGENT402_CREDITS_KEY\` in place of \`AGENT_KEY\` in any stdio block below.`}
\`GET /api/credits/balance\` (Bearer) reports what a credits key has left. Every route also answers a stock x402 \`402\`
(${RAILS_COUNT_MD_TOKEN}) and an MPP challenge, so any x402 client pays with no key.

**In every block below that holds a wallet key, use a new wallet holding only
a few dollars of USDC. Never your main wallet.**

${getWalletMarkdown()}

## Where each host keeps its MCP config

Each host below has two blocks: the hosted connector (free tier, no key) and
the stdio server that pays from a wallet.

| Host | MCP config |
| --- | --- |
| Claude Code | \`claude mcp add\`, or \`.mcp.json\` at the project root |
| Grok Build (formerly Cursor) | \`.cursor/mcp.json\` in the project, or \`~/.cursor/mcp.json\` for every project |
| VS Code | \`.vscode/mcp.json\` in the workspace, or the user profile (\`MCP: Open User Configuration\`; \`MCP: Add Server\` writes either). Copilot's agent mode reads it, and VS Code keeps the key in a prompted input, outside the file |
| Windsurf | \`~/.codeium/windsurf/mcp_config.json\`. Cascade caps the tools it can see at 100 across servers (this connector lists a small fixed set), and \`\${env:VAR}\` reads the key from the environment |
| Cline | MCP Servers icon, Configure tab, Configure MCP Servers (the CLI reads \`~/.cline/mcp.json\`) |
| Roo Code | Settings icon, then Edit Global MCP (\`mcp_settings.json\`) or Edit Project MCP (\`.roo/mcp.json\`, which wins on a name clash) |
| OpenAI Codex CLI | \`codex mcp add\`, or \`~/.codex/config.toml\` |
| Gemini CLI | \`gemini mcp add\`, or \`~/.gemini/settings.json\` (\`httpUrl\` is the Streamable HTTP key; \`url\` means SSE) |

## Pay from a wallet (local proxy)

The proxy runs on your machine, signs an x402 payment for each call from
your wallet (the key never leaves the machine), and forwards to the
gateway. Any OpenAI-compatible client can use it as its base URL:

\`\`\`bash
npm i agent402-model-provider
npx agent402-model-provider setup     # makes a wallet key file (0600) and prints the address to fund with USDC on Base
export AGENT402_MAX_PER_CALL_USD=5    # per-call ceiling checked before signing (the default; 0 or off turns it off)
npx agent402-model-provider proxy           # run from that folder; serves http://127.0.0.1:8412/v1
\`\`\`

Install the four packages together and run the proxy from the same folder: the
wallet packages are optional peers, and a proxy without them runs unpaid
and logs that x402 payment is unavailable.

Use model \`auto\` or any id from \`GET /v1/models\`. Run
\`npx agent402-model-provider permit2-approve\` once to settle metered calls at actual
usage plus the quote's fixed part, instead of the quote. The proxy also answers the Anthropic wire
(\`POST /v1/messages\`), so Claude Code pays from the same wallet (next section).

## Claude Code

With the local proxy running (above), Claude Code pays each turn from your
wallet, billed per request under a quoted ceiling:

\`\`\`bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8412
export ANTHROPIC_AUTH_TOKEN=unused    # the proxy pays; this value is ignored
claude --model anthropic/claude-sonnet-5.5
\`\`\`

${CREDITS_ON ? "Or" : "With a credits key you already hold, you can instead"} point
it at the metered tier with the credits key as the auth token (Bearer), keep
your usual model names: dated ids like \`claude-haiku-4-5-20251001\` resolve
to the live model:

\`\`\`bash
export ANTHROPIC_BASE_URL=https://agent402.tools/v1/metered
export ANTHROPIC_AUTH_TOKEN=a402_...
claude --model anthropic/claude-sonnet-5.5
\`\`\`

Verified 2026-08-27 with claude-cli 2.1.250: a full turn (110 KB system
prompt + 22 tool schemas, adaptive thinking, streaming) and a tool-use round
trip both complete; each turn is quoted from its own body (\`/v1/metered\`
accepts bodies to 1 MB, with at least 200k input chars) and an upto payment settles actual usage plus the quote's fixed part. Not carried on this wire:
\`output_config\`, \`context_management\` (dropped, the model default applies)
and server-side tools (web search, computer use); Claude Code's own tools are
client tools and work as usual.

Tools over the hosted connector (free tier and discovery, no key):

\`\`\`bash
claude mcp add --transport http -s user agent402 https://agent402.tools/mcp
\`\`\`

Paid tools from a wallet, through the stdio server:

\`\`\`bash
npx -y agent402-mcp@${AGENT402_MCP_VERSION} setup   # asks for the key once (hidden), stores it in the OS keychain
claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}
# After changing the pinned version, before restarting the app (the first start is then not a download):
${afterVersionChangeCommands()}
\`\`\`

Or in \`.mcp.json\` at the project root:

\`\`\`json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "\${AGENT_KEY}" }
    }
  }
}
\`\`\`

## Grok Build (formerly Cursor)

Cursor is now Grok Build and reads the same file; the [Grok Build (formerly Cursor) page](/integrations/grok-build) has both blocks.

Remote, no key:

\`\`\`json
{ "mcpServers": { "agent402": { "url": "https://agent402.tools/mcp" } } }
\`\`\`

Paid tools from a wallet:

\`\`\`json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "0x..." }
    }
  }
}
\`\`\`

## Paperclip

Add the hosted connector to a Paperclip company as a custom MCP server:

1. Open **Connectors**, then **Connect your own MCP server**.
2. Paste \`https://agent402.tools/mcp\`. The connector needs no sign-in
   and no key, so Paperclip goes straight to the discovered actions.
3. Choose which agents can use the connection, then save.

With no wallet, \`catalog.search\`, \`catalog.find\`, \`payment.info\` and
\`server.describe\` answer for free, and \`catalog.call\` runs the pure-CPU
tools free through proof-of-work, rate-limited. Paid tools, the flagship web and market
tools among them, {{connectorPaidAnswer}}, and a call that carries no payment
is never charged. Paperclip's connectors take a URL; to pay from your own
wallet, add the stdio server from the Grok Build block above, with \`AGENT_KEY\`
set, as an MCP server on the agent itself. Prices are on [/pricing](/pricing).

Each action has its own setting on the connection's **Permissions** tab:
**Allowed** runs it without review, **Ask first** waits for a person to
approve each call, and **Off** removes it from the agent. A new connection
starts every action at **Allowed**. \`catalog.call\` and each flagship action
({{mcpRunActions}}) run a tool; set all of them to **Ask first** to review
every run.

## HarnessRouter

Add the hosted connector to a HarnessRouter workspace as a remote MCP server:

1. In the console, open **Add-ons** and add an MCP server.
2. Name it \`agent402\` and give it the address \`https://agent402.tools/mcp\`.
   The connector needs no sign-in and no key, so leave the server's token
   field empty.
3. To change which tools one setup uses, open the setup in **Studio** and
   choose **Settings**.

Over the API, a harness lists the connector in \`mcp_servers\` when you
create it:

\`\`\`bash
curl -s -X POST "$HARNESSROUTER_BASE_URL/v1/harnesses" \\
  -H "Authorization: Bearer $HARNESSROUTER_API_KEY" -H "Content-Type: application/json" \\
  -d '{"name":"Research agent","base":"claude-code",
       "mcp_servers":[{"name":"agent402","url":"https://agent402.tools/mcp","transport":"http"}]}'
\`\`\`

\`PUT /v1/harnesses/{id}\` replaces the whole configuration, so to add the
connector to a harness that already exists, read it first and send back its
current fields with the entry appended to \`mcp_servers\`.

With no wallet the connector answers as in the Paperclip section above. To
pay from your own wallet, put the stdio server from the
Grok Build block above, with \`AGENT_KEY\` set, in a plugin's \`mcp.json\`:
HarnessRouter runs a stdio server only from a plugin, inside the session,
where the agent can read its variables. Prices are on [/pricing](/pricing).

## Continue

\`config.yaml\`. A model entry for chat, plus the connector for agent mode:

\`\`\`yaml
models:
  - name: Agent402 (metered)
    provider: openai
    apiBase: http://127.0.0.1:8412/v1   # the local wallet proxy (above)
    apiKey: unused                      # the proxy pays from your wallet
    model: openai/gpt-6-luna
    roles:
      - chat
mcpServers:
  - name: Agent402
    type: streamable-http
    url: https://agent402.tools/mcp
\`\`\`

Any id from \`/v1/models\` works as \`model\`. With a credits key you already
hold, use \`apiBase: https://agent402.tools/v1/metered\` and the key as
\`apiKey\` instead. The metered route takes
${TIERS["v1-chat-metered"].maxInputChars.toLocaleString("en-US")} characters of input per request on every model, and more on a
model with a larger context window, up to ${METERED_MAX_INPUT_CHARS_CEILING.toLocaleString("en-US")}.

## ElizaOS

Tools: the [\`agent402-actions-plugin\`](https://www.npmjs.com/package/agent402-actions-plugin)
plugin adds \`AGENT402_FIND\` / \`AGENT402_CALL\` / \`AGENT402_ABOUT\` actions
(\`"plugins": ["agent402-actions-plugin"]\`, setting \`AGENT402_WALLET_KEY\` to an
EVM key holding USDC, or \`AGENT402_CREDITS_KEY\` for a credits key you already hold).
Models: the OpenAI plugin reads its base URL from the environment, so no code
changes. With the local wallet proxy running (above):

\`\`\`bash
OPENAI_BASE_URL=http://127.0.0.1:8412/v1
OPENAI_API_KEY=unused
OPENAI_LARGE_MODEL=anthropic/claude-sonnet-5.5
OPENAI_MEDIUM_MODEL=openai/gpt-6-luna
\`\`\`

The proxy serves chat. Embeddings live at \`/v1/embeddings\`
($${EMBEDDINGS_PRICE} a call), which the proxy does not forward: with a credits
key you already hold, set \`OPENAI_EMBEDDING_URL=https://agent402.tools/v1\` and
\`OPENAI_EMBEDDING_MODEL=text-embedding-3-small\`, with the key as the API key.

## Any OpenAI SDK

With the local wallet proxy running (above), point the SDK at it; the proxy
pays each call from your wallet:

\`\`\`python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8412/v1", api_key="unused")
r = client.chat.completions.create(model="openai/gpt-6-luna",
    messages=[{"role": "user", "content": "One sentence on x402."}], max_tokens=60)
print(r.choices[0].message.content)
\`\`\`

With a credits key you already hold, exported as \`AGENT402_CREDITS_KEY\`, call
the metered route directly:

\`\`\`python
import os
from openai import OpenAI
client = OpenAI(base_url="https://agent402.tools/v1/metered", api_key=os.environ["AGENT402_CREDITS_KEY"])
r = client.chat.completions.create(model="openai/gpt-6-luna",
    messages=[{"role": "user", "content": "One sentence on x402."}], max_tokens=60)
print(r.choices[0].message.content)
\`\`\`

\`\`\`js
import OpenAI from "openai";
const apiKey = process.env.AGENT402_CREDITS_KEY;
// Stop here when it is unset: the SDK would otherwise fall back to OPENAI_API_KEY
// and send that key to this base URL.
if (!apiKey) throw new Error("export AGENT402_CREDITS_KEY first");
const client = new OpenAI({ baseURL: "https://agent402.tools/v1/metered", apiKey });
const r = await client.chat.completions.create({ model: "openai/gpt-6-luna",
  messages: [{ role: "user", content: "One sentence on x402." }], max_tokens: 60 });
console.log(r.choices[0].message.content);
\`\`\`

Send an \`Idempotency-Key\` header and the same call repeated within ten minutes
replays the paid answer to the same ${keyedReplayShort(false)}
([${KEYED_REPLAY_RULES_LABEL}](${KEYED_REPLAY_RULES_PATH})).

The same metered pricing is on the Responses wire too, for the OpenAI Agents
SDK and \`responses.create()\`: base URL \`https://agent402.tools/v1/metered\`
(route \`/v1/metered/responses\`), function tools only, \`store\` always false.

## Any Anthropic SDK (Messages wire)

The same metered pricing on the Anthropic Messages wire. From a wallet, point
the SDK's base URL at the local proxy (\`http://127.0.0.1:8412\`, which answers
\`POST /v1/messages\`) with any placeholder key. With a credits key you already
hold, use \`https://agent402.tools/v1/metered\` (route \`/v1/metered/messages\`)
and pass the key as the SDK's \`auth_token\` (sent as \`Authorization: Bearer\`, which
the credits gate reads), not \`api_key\` (sent as \`x-api-key\`):

\`\`\`python
import os
from anthropic import Anthropic
client = Anthropic(base_url="https://agent402.tools/v1/metered", auth_token=os.environ["AGENT402_CREDITS_KEY"])
m = client.messages.create(model="anthropic/claude-haiku-4.5", max_tokens=60,
    messages=[{"role": "user", "content": "One sentence on x402."}])
print(m.content[0].text)
\`\`\`

\`\`\`js
import Anthropic from "@anthropic-ai/sdk";
const authToken = process.env.AGENT402_CREDITS_KEY;
if (!authToken) throw new Error("export AGENT402_CREDITS_KEY first");
// apiKey: null keeps the SDK from reading ANTHROPIC_API_KEY from the
// environment and sending it here as x-api-key.
const client = new Anthropic({ baseURL: "https://agent402.tools/v1/metered", apiKey: null, authToken });
const m = await client.messages.create({ model: "anthropic/claude-haiku-4.5", max_tokens: 60,
  messages: [{ role: "user", content: "One sentence on x402." }] });
console.log(m.content[0].text);
\`\`\`

## Amazon Bedrock AgentCore

An AgentCore Gateway turns \`https://agent402.tools/openapi.json\` into MCP
tools with an OpenAPI target (\`agentcore add gateway-target --type
open-api-schema --schema <path to openapi.json>\`), or aggregates the hosted
connector as an MCP server target. Paid calls ride
[AgentCore Payments](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-concepts.html):
the agent forwards our \`402\` payload, AgentCore signs it from its managed
wallet, and the retry carries the signed payment header; every Agent402 route
answers a stock x402 v2 challenge, so nothing on our side needs configuring.
The Payments plugin's client (User-Agent \`python-httpx\`) gets the x402 offer
alone and pays over x402 with no extra configuration; to pay over MPP on Tempo, send
\`X-Payment-Offers: mpp\` with the request, hold Tempo funds, and configure
the plugin with \`network_preferences_config=["tempo:4217", "eip155:4217"]\`
(Tempo first) and \`buyer_pays_gas_fees=True\`.

## VS Code

Remote, free tier, no key:

\`\`\`json
{ "servers": { "agent402": { "type": "http", "url": "https://agent402.tools/mcp" } } }
\`\`\`

Paid tools from a wallet, the key in a prompted input:

\`\`\`json
{
  "inputs": [{ "type": "promptString", "id": "agent402-key", "description": "EVM private key holding USDC (0x...)", "password": true }],
  "servers": {
    "agent402": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "\${input:agent402-key}" }
    }
  }
}
\`\`\`

## Windsurf

Remote, free tier:

\`\`\`json
{ "mcpServers": { "agent402": { "serverUrl": "https://agent402.tools/mcp" } } }
\`\`\`

Paid tools from a wallet, the key read from the environment:

\`\`\`json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "\${env:AGENT_KEY}" }
    }
  }
}
\`\`\`

## Cline

Remote, free tier:

\`\`\`json
{
  "mcpServers": {
    "agent402": { "type": "streamableHttp", "url": "https://agent402.tools/mcp", "disabled": false, "autoApprove": [] }
  }
}
\`\`\`

Paid tools from a wallet:

\`\`\`json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "0x..." },
      "disabled": false,
      "autoApprove": []
    }
  }
}
\`\`\`

Cline's "OpenAI Compatible" provider takes the models door too: base URL
\`http://127.0.0.1:8412/v1\` (the local wallet proxy) with any placeholder API
key and a model id from \`/v1/models\`, or
\`https://agent402.tools/v1/metered\` with a credits key you already hold as
the API key.

## Roo Code

Remote, free tier:

\`\`\`json
{
  "mcpServers": {
    "agent402": { "type": "streamable-http", "url": "https://agent402.tools/mcp", "alwaysAllow": [], "disabled": false }
  }
}
\`\`\`

Paid tools from a wallet:

\`\`\`json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "0x..." },
      "alwaysAllow": [],
      "disabled": false
    }
  }
}
\`\`\`

## OpenAI Codex CLI

One command for the free tier:

\`\`\`bash
codex mcp add agent402 --url https://agent402.tools/mcp
\`\`\`

Paid tools from a wallet, in \`~/.codex/config.toml\`:

\`\`\`toml
[mcp_servers.agent402]
command = "npx"
args = ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"]
env = { AGENT_KEY = "0x..." }
\`\`\`

Codex as a model host, with a credits key you already hold (the local proxy
does not serve the Responses wire): its \`model_providers\` speak the Responses wire, and
the metered tier serves it at \`/v1/metered/responses\` (quoted per request
from the body, settled at actual usage for a credits key). In
\`~/.codex/config.toml\`:

\`\`\`toml
model_provider = "agent402"
model = "anthropic/claude-haiku-4.5"

[model_providers.agent402]
name = "Agent402 (metered)"
base_url = "https://agent402.tools/v1/metered"
env_key = "AGENT402_CREDITS_KEY"
wire_api = "responses"
\`\`\`

Then \`export AGENT402_CREDITS_KEY=a402_...\` and run \`codex\`. The route is
${isHostedService() ? "proven daily by the paid canary" : "served on this server while its model key is set"}; a full Codex session against it has not yet
been run end to end, so if a turn is refused, the 400 body says exactly which
field (server tools and \`previous_response_id\` are not served).

## Gemini CLI

One command for the free tier:

\`\`\`bash
gemini mcp add --transport http agent402 https://agent402.tools/mcp
\`\`\`

Paid tools from a wallet, in \`~/.gemini/settings.json\`:

\`\`\`json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "0x..." }
    }
  }
}
\`\`\`

## What the same wallet buys

The wallet (or credits key) that pays for chat pays for embeddings, rerank,
images, speech and transcription, 500+ tools, finished reports and monitors,
and the router. Why pay here, with the proof links:
[agent402.tools/docs#why](https://agent402.tools/docs#why).
`,
  },
  {
    slug: "openclaw-model-provider",
    metaDescription: "Point OpenClaw at Agent402's OpenAI-compatible gateway and pay per call in USDC from a wallet over x402, with a plugin that sets up the provider.",
    title: CREDITS_ON ? `Use Agent402 as your OpenClaw model provider: pay by ${creditsPayShort()}, no wallet` : "Use Agent402 as your OpenClaw model provider: pay per call",
    seoTitle: "Agent402 as your OpenClaw model provider",
    description:
      CREDITS_ON
        ? "Point OpenClaw at Agent402's OpenAI-compatible gateway with a prepaid credits key: one config block, auto-routed models at a flat per-call price, paid by " + creditsPayPhrase() + ". Or pay per call in USDC from a wallet over x402."
        : "Point OpenClaw at Agent402's OpenAI-compatible gateway and pay per call in USDC from a wallet over x402: the agent402-model-provider plugin mints the wallet and writes the provider block. A credits key bought earlier still works in the plain config block.",
    md: `
[OpenClaw](https://openclaw.ai) talks to any OpenAI-compatible provider through
one block in \`openclaw.json\`. Agent402's LLM gateway is one of those. ${CREDITS_ON ? `It can be paid **by ${creditsPayPhrase()}**, through a prepaid credits key, so an agent
runs without a crypto wallet. USDC over x402 works too, if you'd rather.

## 1. Get a credits key (${creditsPayShort()}, two minutes)

Buy a pack at [agent402.tools/credits](https://agent402.tools/credits) by ${creditsPayPhrase()}.
The key (\`a402_…\`) is shown once on the thanks page and emailed. It spends on
most paid routes, including every gateway tier below, and
\`GET /api/credits/balance\` (Bearer) reports what is left.` : `New credits keys are not on sale, so the
plugin path in [Pay from a wallet](#pay-from-a-wallet-instead) below is the way
in: with the wallet packages installed, setup generates a wallet you fund with USDC on Base. The plain config block in
this section is for a credits key (\`a402_…\`) bought earlier, which keeps
working; \`GET /api/credits/balance\` (Bearer) reports what is left.

## 1. Use a credits key you already hold`}

Put it in the environment OpenClaw runs in:

\`\`\`bash
export AGENT402_CREDITS_KEY=a402_…
\`\`\`

## 2. Add the provider

OpenClaw sends tens of thousands of characters of system prompt and tool schemas before
your first word, so the model it talks to must accept that much input. The
routed \`auto\` tier caps input at ${TIERS["v1-chat-auto"].maxInputChars.toLocaleString("en-US")} characters and OpenClaw refuses it
as a context overflow before any call is made; the metered route
(\`${TIERS["v1-chat-metered"].route.split(" ")[1].replace("/chat/completions", "")}\`, at least ${TIERS["v1-chat-metered"].maxInputChars.toLocaleString("en-US")} characters and more on a model
with a larger context window, up to ${METERED_MAX_INPUT_CHARS_CEILING.toLocaleString("en-US")}, each model's cap read from
\`meteredMaxInputChars\` on GET /v1/models; each request is quoted from its body from
$${TIERS["v1-chat-metered"].price}) is the one to point OpenClaw at:

\`\`\`json5
// ~/.openclaw/openclaw.json
{
  agents: {
    defaults: {
      model: { primary: "agent402/anthropic/claude-haiku-4.5" },
    },
  },
  models: {
    providers: {
      agent402: {
        baseUrl: "https://agent402.tools${TIERS["v1-chat-metered"].route.split(" ")[1].replace("/chat/completions", "")}",
        // OpenClaw resolves \${VAR} from the environment at runtime, so the key
        // never sits in this file.
        apiKey: "\${AGENT402_CREDITS_KEY}",
        api: "openai-completions",
        timeoutSeconds: 120,
        models: [
          {
            id: "anthropic/claude-haiku-4.5",
            name: "Claude Haiku 4.5 via Agent402 (metered, from $${TIERS["v1-chat-metered"].price}/call)",
            reasoning: false,
            input: ["text"],
            // Agent402 bills per call (the 402 quotes each request), not per token,
            // so OpenClaw's per-token cost display does not apply and stays at zero.
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: ${Math.floor(TIERS["v1-chat-metered"].maxInputChars / 4)},
            maxTokens: ${TIERS["v1-chat-metered"].maxTokens},
          },
        ],
      },
    },
  },
}
\`\`\`

Restart the gateway (\`openclaw gateway restart\`). Every model call now goes to
\`${TIERS["v1-chat-metered"].route}\` with your credits key, paying what
that call costs (quoted from input plus \`max_tokens\`, capped at
$${METERED_MAX_QUOTE_USD} per call). Any id from
[\`/v1/models\`](https://agent402.tools/v1/models) can take Haiku's place.
${meteredTimeoutSentence()}

## Explicit models and the other tiers

The gateway has ${FLAT_TIER_ROWS.length} flat chat tiers, each a fixed price per call, plus a metered route, \`${TIERS["v1-chat-metered"].route.split(" ")[1].replace("/chat/completions", "")}\`, that quotes each request from its body (from $${TIERS["v1-chat-metered"].price} per call):

${FLAT_TIER_TABLE}

To pin a model, add a second provider whose \`baseUrl\` is that tier's path and
whose \`models[]\` list ids from [\`/v1/models\`](https://agent402.tools/v1/models),
for example \`baseUrl: "https://agent402.tools/v1/premium"\` with
\`{ id: "openai/gpt-6.2-sol" }\` and \`{ id: "anthropic/claude-opus-5" }\`. A model sent
to another flat tier's route is priced at its home tier: the 402 quotes that
tier's price, and the paid call is served under that tier's caps.

## Pay from a wallet instead

Every tier answers an x402 \`402\` (${RAILS_COUNT_MD_TOKEN}) and an MPP challenge, so any
x402-capable client can pay per call with no key at all. For OpenClaw the
[\`agent402-model-provider\`](https://www.npmjs.com/package/agent402-model-provider) plugin
runs a loopback proxy that pays and forwards, with a credits key or an x402
wallet, and writes the provider block for you. Explicit models go to the metered
route by default (each request quoted from its body, from
$${TIERS["v1-chat-metered"].price}); \`--flat\` keeps the flat tiers:

\`\`\`bash
openclaw plugins install npm:agent402-model-provider
npx agent402-model-provider setup --write        # no credits key? it makes a wallet on this computer and prints the address to fund
openclaw gateway restart
\`\`\`

OpenClaw 2026.10.1 and later reserve the verified-source badge for plugins in
OpenClaw's own official inventory, so \`openclaw plugins doctor\` lists agent402
as a source it "can't verify" (\`reason=provenance-invalid\`), as it does every
community plugin. The plugin loads and serves as before.

With no credits key and no \`AGENT402_WALLET_KEY\`, \`setup\` generates a wallet
into \`~/.openclaw/agent402/wallet.key\` (0600, never printed) and tells you the
address: send it USDC on Base and every call is paid from it over x402, from
$${TIERS["v1-chat-metered"].price} a call. \`agent402-model-provider wallet\` shows the
balance; \`--credits-key a402_...\` uses a credits key you already hold instead. Every forwarded
call carries an \`Idempotency-Key\`; send your own and a retry with it replays
the paid answer instead of paying twice. The plain config block above needs no plugin.

## What else the same key buys

The credits key (or the wallet) that pays for chat pays for the rest:

- **Four wires on every tier**: OpenAI chat, OpenAI Responses, Anthropic
  Messages and Gemini generateContent, plus streaming, embeddings, rerank, images, video, speech and
  transcription, and a grounded tier that cites the web on every answer.
- **500+ tools** over MCP or HTTP.
- **Finished reports and monitors.**
- **Routing that sources from other sellers**: the
  [smart order router](https://agent402.tools/guides/smart-order-router) buys
  the result from the best-matching external seller and
  sells it to you.

Every price on this page is rendered from the live gateway configuration. Why
pay here, with the proof links: [agent402.tools/docs#why](https://agent402.tools/docs#why).
A failed x402 call is not charged (a payment that lands late is repaid after on-chain proof). ${SETTLE_FIRST_SENTENCE}
`,
  },
  // Buying a seller ad (src/ad-guide.js): while one is sold.
  AD_GUIDE,
];

const GUIDE_INDEX_CSS = `
.gi-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);}
.gi-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-2);}
.gi-list{display:flex;flex-direction:column;gap:var(--sp-4h);}
.gi-card{display:block;background:var(--card);border:1px solid var(--hairline);padding:var(--sp-5) var(--sp-5);text-decoration:none;transition:border-color var(--dur-fast);border-radius:var(--radius);}
.gi-card:hover{border-color:var(--accent);}
.gi-card h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-lg);line-height:1.15;letter-spacing:-.02em;margin:0 0 var(--sp-2);color:var(--ink);}
.gi-card p{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0;}
.gi-more{margin:var(--sp-6) 0 0;}
.gi-more>summary{cursor:pointer;font-weight:700;font-size:var(--fs-lg);color:var(--ink);padding:var(--sp-3) 0;}
`;

const GUIDE_PAGE_CSS = `
.gp-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);}
.gp-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-2);}
.gp-wrap h1{font-family:var(--font-body);font-weight:800;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-6);color:var(--ink);text-wrap:balance;}
@media(max-width:640px){.gp-wrap h1{font-size:var(--fs-2xl);line-height:1.1;}}
.gp-body{font-size:var(--fs-prose);line-height:1.6;color:var(--muted);}
.gp-body h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);line-height:1.1;letter-spacing:-.02em;color:var(--ink);margin:var(--sp-6) 0 var(--sp-3);}
.gp-body p{margin:0 0 var(--sp-4);}
.gp-body ul,.gp-body ol{margin:0 0 var(--sp-4);padding-left:var(--sp-5);}
.gp-body li{margin-bottom:var(--sp-1);}
.gp-body strong{color:var(--ink);}
.gp-body em{font-style:italic;}
.gp-body a{color:var(--accent);text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px;}
.gp-body a:hover{text-decoration:underline;}
.gp-body code{font-family:var(--font-mono);font-size:var(--fs-sm);background:var(--card);border:1px solid var(--hairline);padding:var(--sp-0h) var(--sp-1);border-radius:var(--radius);}
.gp-tw{overflow-x:auto;margin:0 0 var(--sp-4);}
.gp-tw th{white-space:nowrap;}
@media(max-width:600px){.gp-rows{border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);}}
.gp-back{display:inline-block;margin:var(--sp-5) 0 -4px;padding:var(--sp-1) 0;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);text-decoration:none;font-weight:700;}
.gp-back:hover{text-decoration:underline;}
`;

// A guide with `shown` (a switch read at call time) is listed, linked and
// served only while it answers true.
const visibleGuides = () => GUIDES.filter((g) => typeof g.shown !== "function" || g.shown());

/** A guide's FAQ entries, tokens resolved against the catalog: [{ q, a }]. */
function guideFaq(guide, catalog) {
  const list = typeof guide.faq === "function" ? guide.faq() : guide.faq || [];
  return list.map(({ q, a }) => ({ q: resolveGuideTokens(q, catalog), a: resolveGuideTokens(a, catalog) }));
}

// The guides for sellers and server operators, one click away at the end of
// the index: the cards a buyer needs are read without them, and the page stays
// inside its word budget (scripts/test-explainer-page-words.js).
const SELLER_GUIDES = new Set(["sell-your-api-over-x402", "charge-ai-crawlers", "coinbase-business-get-paid-by-agents", "usdg-payments-robinhood-chain", "x402-and-mpp", "x402-facilitators", "why-many-chains", "self-host-x402-server"]);

export function guidesIndex(baseUrl) {
  const title = "Guides: tools, payments and data for AI agents";
  // The card is named only while credits are on sale.
  const description = `Practical guides for AI agents: web search, scraping, headless browsers and data by API, paid per call ${CREDITS_ON ? "by card or over x402" : "over x402"}, or free with proof-of-work.`;
  const canonical = `${baseUrl}/guides`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: title,
    description,
    url: canonical,
    isPartOf: { "@id": `${baseUrl}/#website` },
  };

  const card = (g) => `<a href="/guides/${esc(g.slug)}" class="gi-card">
        <h2>${esc(resolveRailCountTokens(g.title))}</h2>
        <p>${esc(resolveRailCountTokens(GUIDE_LINES[g.slug] || g.description))}</p>
      </a>`;
  const guides = visibleGuides();
  const items = guides.filter((g) => !SELLER_GUIDES.has(g.slug)).map(card).join("\n      ");
  const sellerItems = guides.filter((g) => SELLER_GUIDES.has(g.slug)).map(card).join("\n      ");

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Guides", "/guides"]]);
  const body = `<div class="gi-wrap">
  ${crumbs.nav}
  <section>
  <div class="gi-eyebrow">$ GET /guides</div>
  <h1 class="ml-h1-display">Guides</h1>
  </section>
  <section>
  <div class="gi-list">
      ${items}
  </div>
  ${sellerItems ? `<details class="gi-more"><summary>For sellers and people who run a server</summary>
  <div class="gi-list">
      ${sellerItems}
  </div></details>` : ""}
  </section>
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/guides", jsonLd: [jsonLd, crumbs.ld], extraCss: GUIDE_INDEX_CSS, body });
}

/** A guide's markdown copy (/guides/<slug>.md, or /guides/<slug> with an
 *  Accept that prefers text/markdown): the same text the page renders, tokens
 *  resolved, with its site-relative links made absolute. Null when the guide is not shown. */
export function guideMarkdown(baseUrl, slug, catalog = null) {
  const found = visibleGuides().find((x) => x.slug === slug);
  if (!found) return null;
  const md = typeof found.md === "function" ? found.md(baseUrl) : found.md;
  const title = resolveRailCountTokens(found.title);
  const description = resolveGuideTokens(found.description, catalog);
  const body = String(resolveGuideTokens(md, catalog)).replace(/\]\(\/(?!\/)/g, `](${baseUrl}/`).trim();
  const faq = guideFaq(found, catalog);
  const faqMd = faq.length ? `\n\n## FAQ\n\n${faq.map(({ q, a }) => `### ${q}\n\n${a}`).join("\n\n")}` : "";
  return `# ${title}\n\n${description}\n\n${body}${faqMd}\n\nPage: ${baseUrl}/guides/${found.slug}\n`;
}

/** A rendered table whose cells after the first carry their column's label,
 *  which a phone shows over each once the rows stack (.ml-rowlist). */
function stackedTable(html) {
  const cols = [...html.matchAll(/<th\b[^<>]*>((?:(?!<\/?th\b)[\s\S])*)<\/th>/g)].map((m) => m[1].replace(/<[^<>]+>/g, ""));
  return html.replace(/<tr>(?:(?!<\/?tr>)[\s\S])*<\/tr>/g, (row) => { let i = 0; return row.replace(/<td(?=[ >])/g, (td) => { const label = cols[i++]; return i > 1 && label ? `${td} data-col="${label.replace(/"/g, "&quot;")}"` : td; }); });
}

export function guidePage(baseUrl, slug, catalog = null) {
  const found = visibleGuides().find((x) => x.slug === slug);
  if (!found) return null;
  // A guide whose text reads a runtime switch (receipts, MPP) gives md as a
  // function, read at render, when the gates are mounted.
  const md = typeof found.md === "function" ? found.md(baseUrl) : found.md;
  const g = { ...found, title: resolveRailCountTokens(found.title), md: resolveGuideTokens(md, catalog), description: resolveGuideTokens(found.description, catalog) };

  const title = fitTitle([`${g.title} - Agent402`, g.seoTitle ? `${g.seoTitle} - Agent402` : "", g.seoTitle || g.title]);
  const canonical = `${baseUrl}/guides/${g.slug}`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: g.title,
    description: g.description,
    url: canonical,
    image: `${baseUrl}/card.png`,
    author: siteOrgRef(baseUrl),
    publisher: siteOrgRef(baseUrl),
  };

  // A guide's FAQ: the visible questions and the FAQPage JSON-LD are the same
  // resolved strings, so the markup never says what the page does not.
  const faq = guideFaq(found, catalog);
  const faqHtml = faq.length ? `<h2 id="faq">FAQ</h2>\n${faq.map(({ q, a }) => `<h3>${esc(q)}</h3>\n<p>${esc(a)}</p>`).join("\n")}` : "";
  const faqLd = faq.length ? [{ "@context": "https://schema.org", "@type": "FAQPage", "@id": `${canonical}#faq`, mainEntity: faq.map(({ q, a }) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) }] : [];

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Guides", "/guides"], [g.title, `/guides/${g.slug}`]]);
  const body = `<div class="gp-wrap ml-col">
  ${crumbs.nav}
  <h1 title="${esc(g.title)}">${esc(g.title)}</h1>
  <div class="gp-body">
    ${wrapCodeBlocks(marked.parse(g.md).replace(/<table>[\s\S]*?<\/table>/g, (t) => (g.stackTables ? `<div class="gp-tw gp-rows ml-rowlist">${stackedTable(t)}</div>` : `<div class="gp-tw">${t}</div>`)))}
    ${faqHtml}
  </div>
  ${integrationsBlock(g.slug)}
  <a href="/guides" class="gp-back">Back to guides</a>
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({ title, description: firstFit([g.metaDescription, g.description]) || g.description, canonical, baseUrl, activePath: "/guides", jsonLd: [jsonLd, crumbs.ld, ...faqLd], extraCss: GUIDE_PAGE_CSS, body, article: articleDates(`/guides/${g.slug}`), alternates: [{ type: "text/markdown", href: `${canonical}.md` }] });
}

export const guideSlugs = () => (bundledDocsShown() ? visibleGuides() : []).map((g) => g.slug);

/** The guides whose text names a tool by its page (`/tools/<slug>`) or its
 *  route path as a whole path segment, as { slug, title }, in guide order. A
 *  tool page links them so a reader of the tool finds the worked example that
 *  uses it. A markdown link target is a GET: it counts for a GET tool only, so
 *  a link to a free read at the same path (GET /api/stats) is not read as the
 *  POST tool of that path. Read once per tool. */
const guidesNamingMemo = new Map();
const pathSegmentRe = (path) => new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])`, "g");
export function guidesNaming(tool) {
  const slug = String(tool?.slug || "");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) return [];
  if (guidesNamingMemo.has(slug)) return guidesNamingMemo.get(slug).filter((g) => typeof g.shown !== "function" || g.shown()).map(({ slug: s, title }) => ({ slug: s, title }));
  const route = String(tool.route || "");
  const method = (route.split(" ")[0] || tool.method || "GET").toUpperCase();
  const path = route.includes(" ") ? route.split(" ")[1] : (tool.path || `/api/${slug}`);
  const page = pathSegmentRe(`/tools/${slug}`);
  const names = (md) => {
    page.lastIndex = 0;
    if (page.test(md)) return true;
    if (!/^\/[A-Za-z0-9/_.-]+$/.test(path)) return false;
    for (const m of md.matchAll(pathSegmentRe(path))) {
      // The URL token the path sits in starts after the last space, quote,
      // backtick or opening bracket before it.
      const before = md.slice(Math.max(0, m.index - 200), m.index);
      const linkTarget = /\]\([^\s()`"']*$/.test(before);
      if (linkTarget && method !== "GET") continue;
      return true;
    }
    return false;
  };
  const out = GUIDES.filter((g) => names(String(g.md || ""))).map((g) => ({ slug: g.slug, title: resolveRailCountTokens(g.title), shown: g.shown }));
  guidesNamingMemo.set(slug, out);
  return out.filter((g) => typeof g.shown !== "function" || g.shown()).map(({ slug: s, title }) => ({ slug: s, title }));
}

export const guideTitles = () => Object.fromEntries(visibleGuides().map((g) => [g.slug, resolveRailCountTokens(g.title)]));
/** What /search reads of each guide (src/search-page.js): its title, its
 *  description and its section headings. */
export const guideSearchEntries = () => (bundledDocsShown() ? visibleGuides() : []).map((g) => ({
  slug: g.slug,
  title: resolveRailCountTokens(g.title),
  description: resolveRailCountTokens(g.description),
  headings: (String(g.md || "").match(/^#{1,3} .+$/gm) || []).join(" "),
}));

// The packages a reader of this guide will install next, each linking to its
// /integrations page (map derived in integration-pages.js).
function integrationsBlock(slug) {
  const list = (GUIDE_INTEGRATIONS[slug] || []).map(integrationBySlug).filter(Boolean);
  if (!list.length) return "";
  return `<div class="gp-body"><h2>Packages for this guide</h2><ul>${list.map((i) => `<li><a href="/integrations/${esc(i.slug)}">${esc(i.name)}</a> (<code>${esc(i.pkg)}</code>)</li>`).join("")}</ul></div>`;
}
