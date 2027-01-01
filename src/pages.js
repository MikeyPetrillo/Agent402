// Server-rendered catalogue pages and the OpenAPI spec — all generated from
// the tool catalog so they never drift from what the API actually serves.
import { freePreviewOn, FREE_PREVIEW_URL_MAX, FREE_PREVIEW_OPENAPI_FIELD, FREE_PREVIEW_REGISTER_ANSWER } from "./seller-free-preview-copy.js";
import { isHostedService, operatorIdentity } from "./operator-identity.js";
import { FREE_TIER_LIMITS_WORDS } from "./rate-limit.js";
import { awsPresence, awsBillSentence } from "./aws-presence.js";
import { frontDoorLead, cardPaySentence } from "./front-door-copy.js";
import { EDGAR_MARK_NOTICE, namesEdgar } from "./mark-notices.js";
import { SERVER_VERSION } from "./server-version.js";
import { siteOrgRef, mppOffered } from "./site-org.js";
import { usdToBaseUnits } from "./base-units.js";
import { frontDoorOneLine } from "./front-door.js";
import { leadSentence, SUPPORT_LINE, FOLD_MARKER, payLineHtml } from "./positioning.js";
import { receiptsServed, RECEIPT_FETCH_PATH, RECEIPT_URL_HEADER, RECEIPT_HEADER } from "./receipt-signing.js";
import { STATEMENT_WALLET_HEADER, STATEMENT_PROOF_HEADER } from "./spend-statement-names.js";
import { postQuantumPublished } from "./receipt-post-quantum.js";
import { RECEIPT_FETCH_DAYS } from "./receipt-store.js";
import { gatewayProductSentence } from "./gateway-product-copy.js";
import { PAYMENT_RETRY_VERBS_NOTE } from "./tool-error-fields.js";
import { openapiRequestBody } from "./openapi-request.js";
import { urlCapProperties } from "./url-input-cap.js";
import { asyncAdvice } from "./slow-routes.js";
import { leaderboardCadence } from "./refresh-cadence.js";
import { returningWalletHeaderParams } from "./returning-wallet.js";
import { upstreamKeyHeaderParams } from "./upstream-key.js";
import { binaryTypesOf, responseTypesOf, JSON_MIME } from "./tool-media-type.js";
import { needsAsyncOrWait } from "./slow-sync-window.js";
import { REPO_URL } from "./repo-link.js";
import { isComputePayable } from "./pow.js";
import { responseSchemaFor } from "./openapi-schema.js";
import { sanctionsGeoBlockEnabled } from "./sanctioned-regions.js";
import { captureNote } from "./tool-output-examples.js";
import { withoutUnreferencedComponents } from "./openapi-components.js";
import { BUYING_AT_VOLUME_PATH } from "./volume-guide-path.js";
import { ledgerShell, ledgerFooterCompact, esc as ledgerEsc, breadcrumbTrail, codeBlock, sepRowCss, jsSrc, HOME_CRUMB, NAV_PRIMARY_ACTION } from "./ledger-chrome.js";
import { getWalletShortHtml } from "./get-a-wallet.js";
import { firstFit } from "./seo-meta.js";
import { SKILL_PACKS, PACK_PRICE_RANGE } from "./skills.js";
import { TYPICAL_PRICE_RANGE } from "./typical-price-range.js";
import { agentReportPriceRange, cardReportPriceRange, reportLadderProse } from "./report-tiers.js";
import { MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
import { HUMAN_PRODUCTS, cardCheckoutOffered } from "./human-checkout.js";
import { RAILS_OR, RAILS_PAREN, RAILS_SHORT, railsOrFor, x402EvmOnly, x402RailsFor } from "./rails.js";
import { paidCallFigure, paidCallScript, PAID_CALL_CSS } from "./paid-call-figure.js";
import { routeFailedCallLine, TEMPO_PUSH_SHORT } from "./settlement-footnote.js";
import { JOB_PUSH_EXCEPTION } from "./tempo-push-debts.js";
import { publicPremiumUsdByNetwork as premiumUsdByNetworkName } from "./public-networks.js";
import { gatewayOfferPublic } from "./gateway-nanopayments.js";
import { cashcatGuidanceSentence } from "./cashcat-accept.js";
import { defHasLastingEffect } from "./hangup-forgiveness.js";
import { mppOffersFor, mppRailsPhrase, mppOfferShortProse, mppOfferGateClauseIfOffered, mppOfferGateSentenceIfOffered } from "./mpp-offers.js";
import { mppSessionRouteOffers, MPP_SESSIONS_GUIDE_SLUG } from "./mpp-sessions.js";
import { onrampOffered, BUY_USDC_LINE, BUY_USDC_EXPIRES_SECONDS, BUY_USDC_GUIDE_PATH, BUY_USDC_TERMS, BUY_USDC_PROOF } from "./onramp-offer.js";
import { ONRAMP_SESSION_PATH } from "./onramp-session.js";
import { tempoOfferedFor, tempoDiscoveryInfo } from "./mpp-tempo.js";
import { WALLET_ONLY_POLICY_REASON, powCostPhrase } from "./pow.js";
import { creditsSalesEnabled, creditsPayPhrase, creditsConnectorOn, noSignupSentence, CREDITS_CONNECTOR_PATH, creditsApiPurchaseOn, CREDITS_PURCHASE_PATH, creditsTermsVersion } from "./credits-sales.js";
import { paysThirdParty } from "./third-party-routes.js";
import { walletPayHtml, walletPayScript, WALLET_PAY_CSS, WALLET_PAY_CARD_LINE, WALLET_PAY_CARD_LINE_SHORT, WALLET_PAY_ASK, WALLET_PAY_ASK_SHORT } from "./wallet-pay.js";
import { creditsRunHtml, creditsRunScript, CREDITS_RUN_CSS } from "./credits-run.js";
import { ncTaxableKind } from "./nc-sales-tax.js";
import { crawlIntervalLabel, discoveryIntervalLabel, LISTING_STALE_AFTER_MS } from "./crawl-cadence.js";
import { CRAWL_ERROR_CAUSES } from "./crawl-error-cause.js";
import { routerChoiceSentence, routingProofSentence } from "./routing-proof.js";
import { IDEM_MAX_BODY_LABEL, KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE, keyedReplayShort, KEYED_REPLAY_RULES_LABEL, KEYED_REPLAY_RULES_PATH, KEPT_ANSWER_HEADER, KEPT_ANSWER_VALUE, KEPT_ANSWER_SENTENCE } from "./idempotency-limits.js";
import { mppFlagshipRows } from "./mpp-flagship.js";
import { PRICED_BY_MODEL_NOTE } from "./tools/llm-gateway-kit.js";
import { meteredTwinPath, meteredQuoteSentence, meteredRoutesInline, flatTiersLine, isMeteredChatSlug, meteredTimeoutSentence, meteredTimeoutShort } from "./metered-lead.js";
import { PARAM_ALIASES, requiredFieldAliasesOf } from "./input-aliases.js";
import { kalshiToolsEnabled } from "./kalshi-switch.js";
import { UNIT_CATEGORIES } from "./tools/convert-gen.js";
import { toolJudgeEnabled } from "./tool-judge.js";
import { fromPriceLabel, leastServedUsdOf } from "./quoted-from.js";
import { CARD_ART_VERSION } from "./brand-mark.js";
import { stepsDone } from "./build-steps.js";
import { SETTLE_FIRST_SENTENCE, settleFirstClause } from "./settle-first-copy.js";
import { PUBLIC_REFUND_STATUSES } from "./refund-status-word.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { publicIndexNoSaleText } from "./facilitator-public-index.js";
import { ATTRIBUTION_TAILS } from "./data-attribution.js";
import { TOOL_LINES, TOOL_LINE_MAX_WORDS } from "./tool-lines.js";
import { AGENT402_MCP_VERSION } from "./mcp-flagship.js";
import { proseHtml, proseCodeHtml } from "./prose-html.js";
import { SUCCESS_ANSWER } from "./chargeable-answer.js";

// A price in base units of an offer's token (src/base-units.js), or null
// when the price is not a dollar figure.
const baseUnitsOrNull = (usd, decimals) => { try { return String(usdToBaseUnits(usd, decimals)); } catch { return null; } };

export const CATEGORIES = {
  web: { label: "Web and documents", blurb: "Read the live web: browser rendering, screenshots, article extraction, PDFs, metadata." },
  memory: { label: "Agent memory and coordination", blurb: "The stateful layer a stateless agent can't build for itself: durable wallet-keyed KV with TTL, atomic counters/locks, shared namespaces other agents can reach (grants), a tamper-evident audit log, and similarity recall. The payment is the identity, so there is no signup." },
  network: { label: "Network and domains", blurb: "DNS, TLS certificates, WHOIS/RDAP, uptime checks, robots.txt and sitemaps." },
  data: { label: "Live public data", blurb: "Keyless real-time government and market data: dataset search across data.gov, NWS weather alerts, USGS earthquakes, currency rates, barcode product lookup." },
  payments: { label: "Payments and x402", blurb: "Non-custodial x402 tooling: decode HTTP 402 quotes, verify on-chain USDC settlements, read balances, tx status and gas across the EVM chains each tool lists, and build EIP-3009 transfer authorizations. The agent signs with its own key; these tools never touch funds." },
  conversion: { label: "Data conversion", blurb: "JSON ⇄ CSV/YAML/XML, markdown ⇄ HTML, diffs and queries: the formats agents juggle constantly." },
  text: { label: "Text processing", blurb: "Slugs, case conversion, diffs, regex, keywords, token estimates, edit distance, readability, PII redaction." },
  math: { label: "Math and finance", blurb: `Safe expression calculator, statistics, unit conversion across ${Object.keys(UNIT_CATEGORIES).length} categories (${Object.keys(UNIT_CATEGORIES).slice(0, 3).join(", ")} and more) via POST /api/unit-convert, percentage/number formatting, CIDR subnets, compound interest and loan math.` },
  encoding: { label: "Encoding and crypto", blurb: "Hashes, HMAC signatures, base64/hex, JWT decoding, TOTP codes." },
  identifiers: { label: "Generators and IDs", blurb: "UUIDs, ULIDs, passwords, secure randomness, QR codes." },
  time: { label: "Time and scheduling", blurb: "Timezone-aware clocks, epoch conversion, cron parsing, durations." },
  validation: { label: "Validation and parsing", blurb: "Emails (with MX), URLs, IPs, user agents, colors, semver, IBAN, card numbers." },
  llm: { label: "LLM gateway", blurb: "An OpenAI-compatible API you pay per call, no account. Model-backed: third-party models answer, on flat quality tiers and a metered tier, plus embeddings and image generation, model-optional auto-routing, streaming, and a default-on prompt cache. See /v1 in the OpenAPI spec for the full wire format." },
  // Every category the catalog actually uses must have an entry here. This map
  // is the source for the /tools category pages, the /api/pricing categories
  // map, /.well-known/x402 capabilities, and llms.txt - so a category missing
  // from it is a 404 page, an unlabelled price row, a capabilities total that
  // does not reconcile, and tools absent from the agent-readable catalog. It
  // was short by ten keys covering 195 entries (37% of the catalog), which is
  // why seller-trust and the chain-read primitives were invisible to agents.
  crypto: { label: "Crypto and onchain data", blurb: "Keyless reads across chains: token prices and metadata, order books, stablecoin peg health, wallet balances and transaction history, NFT holdings and metadata, gas snapshots." },
  chain: { label: "Sanctions and address screening", blurb: "Sanctions checks: screen any blockchain address against every digital currency address on the OFAC SDN list, or a person or company name against the list's entries, with the sanctioned entity named on a match." },
  wallet: { label: "Wallet operations", blurb: "Multi-chain balance reads, testnet funding, onramp links, and SQL over onchain data. Non-custodial: the agent signs with its own key." },
  ai: { label: "AI and compute", blurb: "Inference and generation priced per call: chat tiers, image generation, text-to-speech and speech-to-text." },
  "skill-pack": { label: "Skill packs", blurb: "Multi-tool workflows that run server-side in one request: one payment, one settlement, and a single response with a partial-success envelope if a step fails. Cheaper to integrate than orchestrating the steps yourself." },
  "date-time": { label: "Calendar and date math", blurb: "ISO weeks, leap years, day-of-year, epoch conversion, and movable-feast dates: the calendar edge cases that are easy to get subtly wrong." },
  research: { label: "Market and demand research", blurb: "Analyzed reads over this catalog's own demand and the open x402 ecosystem: what agents ask for, what sells, and company research." },
  agent: { label: "Routing and delegation", blurb: "The Smart Order Router: describe a task and it resolves the best-matching tool and runs it in one call, from this catalog or bought from an external x402 seller and resold to you, in tiers by underlying price." },
  api: { label: "API primitives", blurb: "Building blocks for services that front an agent: CAPTCHA generation and verification." },
  x402: { label: "x402 seller intelligence", blurb: "Evidence about other x402 sellers, at three depths: the router's own gate field by field (crawl health, advertised chains, observed settlement counts), the assembled record for one origin (price provenance, advertised wallets against the wallets actually paid, settlement evidence per source, the dispatch verdict per chain), and a live payability check that buys one real call and reports every leg." },
};

/** Flatten the catalog into renderable tool descriptors. */
/** The path of a tool page's markdown copy: the page path plus .md, except
 *  for a slug that is also a category key, whose /tools/<key>.md has always
 *  been that category's markdown catalog (src/category-markdown.js): that
 *  tool's copy is /tools/<slug>/index.md (every tool answers there too). */
export const toolMarkdownPath = (slug) => (Object.hasOwn(CATEGORIES, slug) ? `/tools/${slug}/index.md` : `/tools/${slug}.md`);

export function toolList(catalog) {
  return Object.entries(catalog).map(([route, def]) => {
    const [method, path] = route.split(" ");
    const tool = { route, method, path, ...def };
    // server.js marks a route that may settle first with a non-enumerable
    // `settlesFirst`, which a spread drops; the tool page reads it, and no
    // listing that serializes the entry picks it up.
    if (def && def.settlesFirst === true) Object.defineProperty(tool, "settlesFirst", { value: true, configurable: true });
    return tool;
  });
}


function payExample(baseUrl, tool) {
  const { method, path, discovery } = tool;
  if (method === "GET") return `const res = await payFetch("${baseUrl}${path}${exampleQueryString(tool)}");`;
  return `const res = await payFetch("${baseUrl}${path}", {
  method: "${method}",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(${JSON.stringify(discovery?.input ?? {}, null, 2).split("\n").join("\n  ")}),
});`;
}

// Format a cache TTL (in seconds) as the smallest unit that reads cleanly.
// Used by the "Cached" badge on /tools/{slug}.
function fmtTtl(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const TOOL_TITLE_MAX = 60;

/** The price as a buyer meets it: a flat "$0.001" or, for a route that quotes
 *  each request from its body, the floor it starts at. */
/** A catalog price as USD, e.g. "$0.010" -> 0.01. */
export function priceUsdOf(tool) {
  return Number(String(tool?.price ?? "").replace(/[^0-9.]/g, "")) || 0;
}

/** One display form for a catalog price: at least two decimals, no trailing
 *  zeros past them ("$3.3" -> "$3.30", "$0.010" -> "$0.01", "$0.001" kept). */
export function displayPrice(price) {
  const raw = String(price ?? "");
  const m = raw.match(/^\$(\d+)(?:\.(\d+))?$/);
  if (!m) return raw;
  let frac = (m[2] || "").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `$${m[1]}.${frac}`;
}

export function priceWords(tool) {
  if (tool.quoteRange && Number.isFinite(tool.quoteRange.maxUsd) && tool.quoteRange.maxUsd > tool.quoteRange.minUsd) {
    const from = displayPrice(fromPriceLabel(tool));
    return { short: `from ${from}`, long: `quoted per request from ${from}` };
  }
  const p = displayPrice(tool.price);
  return { short: p, long: `${p} per call` };
}

// A cut name never ends on a word that leads into what was cut: a
// preposition, article or conjunction ("against the"), or a number or range
// ("1991-2020"), which only reads with the word after it.
const TITLE_DANGLING_WORD = /^(?:a|an|the|and|or|nor|but|of|to|for|in|on|at|by|from|with|without|into|onto|over|under|per|via|vs|versus|against|than|as|about|across|after|before|between|through|within|its|their|your|each|every|any|no)$/i;
const TITLE_NUMBER_WORD = /^[$]?\d[\d.,:/%\u2013-]*$/;
/** Name for a title: parentheticals dropped first, then cut at a word, then
 *  backed off past any dangling word the cut left at its end. */
export function titleName(name, room) {
  let n = String(name).trim();
  if (n.length <= room) return n;
  const noParen = n.replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
  if (noParen.length && noParen.length <= room) return noParen;
  n = noParen || n;
  const cut = n.slice(0, room + 1);
  const ws = cut.lastIndexOf(" ");
  const trim = (t) => t.replace(/[\s,;:+&\-]+$/g, "");
  let out = trim(ws > room * 0.5 ? cut.slice(0, ws) : n.slice(0, room));
  for (let words = out.split(" "); words.length > 1; ) {
    const last = words[words.length - 1];
    if (!TITLE_DANGLING_WORD.test(last) && !TITLE_NUMBER_WORD.test(last)) break;
    words.pop();
    out = trim(words.join(" "));
    words = out.split(" ");
  }
  return out;
}

/** Page title, at most 60 characters: "<Name> API - $0.001/call | Agent402",
 *  shedding the brand, then the parenthetical, then words, never the price. */
export function toolTitle(tool) {
  const p = priceWords(tool).short;
  const tail = ` API - ${p}/call`;
  const brand = " | Agent402";
  const full = `${tool.name}${tail}${brand}`;
  if (full.length <= TOOL_TITLE_MAX) return full;
  const withBrand = `${titleName(tool.name, TOOL_TITLE_MAX - tail.length - brand.length)}${tail}${brand}`;
  const noBrand = `${titleName(tool.name, TOOL_TITLE_MAX - tail.length)}${tail}`;
  // Keep the brand when the name survives it intact, otherwise spend the room on the name.
  const nameIntactWithBrand = titleName(tool.name, TOOL_TITLE_MAX - tail.length - brand.length) === tool.name;
  return nameIntactWithBrand ? withBrand : noBrand;
}

/** First sentence of a description: up to the first period, question mark or
 *  exclamation mark that ends the text or is followed by a capital, a bracket
 *  or a quote. A mark inside an open parenthesis, or the period of "e.g.",
 *  "i.e." or "vs.", ends nothing. */
export function firstSentence(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  const end = /[.!?](?=\s+[A-Z(`"]|$)/g;
  let out = s;
  for (let m = end.exec(s); m; m = end.exec(s)) {
    const head = s.slice(0, m.index + 1);
    const last = m.index + 1 === s.length;
    if (!last && (/(?:^|[^a-z])(?:e\.g|i\.e|vs)\.$/i.test(head) || head.split("(").length > head.split(")").length)) continue;
    out = head;
    break;
  }
  return /[.!?]$/.test(out) ? out : `${out}.`;
}

/** The one line a directory row shows for a tool (src/tool-lines.js): the
 *  description's first sentence when it is short, else the tool's written
 *  line. A tool with neither shows its first sentence whole, never a cut
 *  (scripts/test-tool-lines.js fails the catalog until it has a line). */
export function toolLine(tool) {
  const first = firstSentence(tool?.description);
  if (first.trim().split(/\s+/).length <= TOOL_LINE_MAX_WORDS) return first;
  return TOOL_LINES[tool?.slug] || first;
}

// The end of the last whole sentence inside `head`: the index just past its
// closing mark, or -1. firstSentence's rule for what ends a sentence (a mark
// before a space and a capital, a digit, a bracket or a quote; never "e.g.",
// "i.e." or "vs.", never inside an open parenthesis), and a sentence of under
// three words is not kept alone.
function lastSentenceEnd(head) {
  let cut = -1;
  for (const m of head.matchAll(/[.!?](?=\s+[A-Z0-9(`"])/g)) {
    const upTo = head.slice(0, m.index + 1);
    if (/(?:^|[^a-z])(?:e\.g|i\.e|vs)\.$/i.test(upTo) || upTo.split("(").length > upTo.split(")").length) continue;
    if (upTo.trim().split(/\s+/).length >= 3) cut = m.index + 1;
  }
  return cut;
}

/** `text` held to `max` characters. Whole sentences where at least one fits
 *  (a description cut inside a sentence reads as broken in a search result);
 *  only a first sentence longer than `max` is cut at a word. */
function cutAtWord(text, max) {
  const s = String(text).trim();
  if (s.length <= max) return s;
  const head = s.slice(0, max + 1);
  const cut = lastSentenceEnd(head);
  if (cut > 0) return head.slice(0, cut).trim();
  const ws = head.lastIndexOf(" ");
  let words = (ws > 0 ? head.slice(0, ws) : head.slice(0, max)).replace(/[\s,;:\-(]+$/g, "").trim().split(" ");
  // A cut that ends on a connecting word ("... by hash on") reads as broken.
  while (words.length > 3 && /^(a|an|the|of|on|in|to|for|by|and|or|with|from|at|as|via|into|its)$/i.test(words.at(-1))) words.pop();
  return words.join(" ").replace(/[\s,;:\-(]+$/g, "") + ".";
}

/** Meta description, 120-155 characters, built from the tool's own sentence
 *  plus the price and how it is paid - different on every page because the
 *  description, price and route are. */
export function toolMetaDescription(tool, { computePayable = false, mpp = true, byCard = false } = {}) {
  const MAX = 155, MIN = 120;
  const p = priceWords(tool).long;
  const how = byCard ? `${p} by card or over x402` : `${p} over x402`;
  const payText = tool.creditsOnly === true ? `${p}, paid from prepaid credits only.` : computePayable ? `${how}, or free with proof-of-work.` : `${how}${mpp ? " or MPP" : ""}.`;
  // The price words open their own sentence ("Quoted per request from ...").
  const pay = payText.charAt(0).toUpperCase() + payText.slice(1);
  const room = MAX - pay.length - 2;
  let lead = String(tool.description || tool.name).replace(/\s+/g, " ").trim();
  // A first sentence too long for the room gives way to the tool's written
  // line (toolLine) when that fits whole; only then is a sentence cut.
  const line = String(toolLine(tool) || "").replace(/\s+/g, " ").trim();
  if (lead.length > room && lastSentenceEnd(lead.slice(0, room + 1)) < 0 && line && line.length <= room) lead = line;
  lead = cutAtWord(lead, room);
  if (!/[.!?]$/.test(lead)) lead += ".";
  let out = `${lead} ${pay}`;
  // The route never ends a sentence: a crawler that reads "/api/<slug>." as an
  // address asks for the path with the period (scripts/test-url-sentence-end.js).
  const route = ` ${tool.method} ${tool.path} needs no API key or signup.`;
  const noKey = " No API key or signup.";
  const fillers = [
    route,
    noKey,
    (tool.tags || []).length ? ` Tags: ${(tool.tags || []).slice(0, 4).join(", ")}.` : "",
    ` Category: ${CATEGORIES[tool.category]?.label ?? tool.category}.`,
  ];
  let routeSaid = false;
  for (const f of fillers) {
    if (out.length >= MIN) break;
    if (f === noKey && routeSaid) continue;
    if (f && out.length + f.length <= MAX) { out += f; routeSaid = routeSaid || f === route; }
  }
  return out.length > MAX ? out.slice(0, MAX) : out;
}

/** Related tools: same category and shared tags score highest; skill packs
 *  only relate to other packs. Deterministic for a given catalog. */
export function relatedTools(tool, tools, limit = 6) {
  const tags = new Set((tool.tags || []).map((t) => String(t).toLowerCase()));
  const isPack = tool.category === "skill-pack";
  return tools
    .filter((t) => t.slug !== tool.slug && (t.category === "skill-pack") === isPack)
    .map((t) => {
      const shared = (t.tags || []).filter((x) => tags.has(String(x).toLowerCase())).length;
      return { t, score: (t.category === tool.category ? 3 : 0) + shared * 2 };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.t.slug.localeCompare(b.t.slug))
    .slice(0, limit)
    .map((r) => r.t);
}

/** "string", "integer (1-64)", "one of: sha256, sha512" ... from a JSON Schema property. */
function schemaType(v = {}) {
  let t = Array.isArray(v.type) ? v.type.join(" | ") : (v.type || (v.enum ? "string" : "any"));
  if (t === "array" && v.items?.type) t = `array of ${v.items.type}`;
  const bits = [];
  if (Array.isArray(v.enum) && v.enum.length) bits.push(`one of: ${v.enum.slice(0, 12).map(String).join(", ")}${v.enum.length > 12 ? ", ..." : ""}`);
  if (Number.isFinite(v.minimum) || Number.isFinite(v.maximum)) bits.push(`${Number.isFinite(v.minimum) ? v.minimum : ""}-${Number.isFinite(v.maximum) ? v.maximum : ""}`);
  if (v.format) bits.push(v.format);
  if (v.default !== undefined) bits.push(`default ${typeof v.default === "string" ? v.default : JSON.stringify(v.default)}`);
  return bits.length ? `${t} (${bits.join("; ")})` : t;
}

function exampleValueType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length && typeof v[0] === "object" && v[0] !== null ? "array of objects" : v.length ? `array of ${typeof v[0]}` : "array";
  return typeof v;
}

function codeList(names, max = 4) {
  const shown = names.slice(0, max).map((n) => `<code>${ledgerEsc(n)}</code>`);
  const more = names.length > max ? ` and ${names.length - max} more` : "";
  if (shown.length <= 1) return shown.join("") + more;
  return more ? `${shown.join(", ")}${more}` : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

/** The query string a GET tool's documented input becomes, "" when it has none.
 *  ONE builder for the curl example and the proof-of-work snippet, so the two
 *  cannot send different inputs. */
export function exampleQueryString(tool) {
  const input = tool.discovery?.input ?? {};
  const qs = new URLSearchParams(Object.entries(input).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])).toString();
  return qs ? `?${qs}` : "";
}

// Content types a tool answers with as raw bytes (the route binder's
// { __binary, contentType } sentinel): src/tool-media-type.js, shared with the
// x402 listing and /api/pricing.
export { binaryTypesOf };

const listWords = (xs, joiner = "or") => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} ${joiner} ${xs.at(-1)}`);

/** The request the proof-of-work snippet sends: { url, method, headers, body }.
 *  Exported so a test can send exactly what the page publishes. */
export function powSnippetRequest(baseUrl, tool) {
  const input = tool.discovery?.input ?? {};
  const isGet = tool.method === "GET";
  return {
    url: `${baseUrl}${tool.path}${isGet ? exampleQueryString(tool) : ""}`,
    method: tool.method,
    body: isGet ? null : JSON.stringify(input),
  };
}

/** The page's Python sample, standard library only: on a proof-of-work tool
 *  the free call (the same request as the JavaScript snippet), on any other
 *  the 402 and the quote its PAYMENT-REQUIRED header carries. */
export function pythonExample(baseUrl, tool, { computePayable = false } = {}) {
  const req = powSnippetRequest(baseUrl, tool);
  const send = (headers) => `req = urllib.request.Request(${JSON.stringify(req.url)}, method=${JSON.stringify(req.method)}${req.body != null ? `, data=${JSON.stringify(req.body)}.encode()` : ""}, headers={${[...headers, ...(req.body != null ? ['"Content-Type": "application/json"'] : [])].join(", ")}})`;
  if (computePayable) return `import hashlib, json, urllib.request

def zero_bits(digest):
    n = 0
    for b in digest:
        if b:
            return n + 8 - b.bit_length()
        n += 8
    return n

c = json.load(urllib.request.urlopen(${JSON.stringify(`${baseUrl}/api/pow/challenge?slug=${tool.slug}`)}))
n = 0
while zero_bits(hashlib.sha256(f"{c['challenge']}:{n}".encode()).digest()) < c["difficulty"]:
    n += 1
${send(['"X-Pow-Solution": f"{c[\'token\']}:{n}"'])}
print(json.load(urllib.request.urlopen(req)))`;
  return `import base64, json, urllib.error, urllib.request

${send([])}
try:
    urllib.request.urlopen(req)
except urllib.error.HTTPError as e:
    quote = json.loads(base64.b64decode(e.headers["PAYMENT-REQUIRED"]))
    print(e.code, [(a["network"], a["amount"]) for a in quote["accepts"]])  # the price, per chain, in base units`;
}

/** The tool page's run control (assets/js/tool-run.js): the published
 *  example sent from the browser to this same origin. A proof-of-work tool
 *  solves the challenge in the page and shows the answer; any other tool is
 *  sent with no payment, so the answer is the route's own 402 quote: no
 *  wallet, nothing charged. Rendered hidden, so a page without script shows
 *  no dead button; the script unhides it. A slow route that answers 400 to a
 *  call with neither wait header is sent Prefer: wait, as the page says. */
export function toolRunHtml(tool, { computePayable = false } = {}) {
  const e = ledgerEsc;
  const req = powSnippetRequest("", tool);
  const prefer = !computePayable && tool.runSeconds && needsAsyncOrWait(tool.asyncProfile) ? `wait=${tool.runSeconds}` : "";
  const label = computePayable ? "Run the example" : "Request the 402 quote";
  return `<div class="tp-run" data-tool-run hidden>
  <button type="button" class="btn btn-secondary btn-sm" data-run-url="${e(req.url)}" data-run-method="${e(tool.method)}"${req.body != null ? ` data-run-body="${e(req.body)}"` : ""}${computePayable ? ` data-run-pow="${e(tool.slug)}"` : ""}${prefer ? ` data-run-prefer="${e(prefer)}"` : ""}>${label}</button>
  <p class="tp-run-status" role="status" aria-live="polite"></p>
  ${codeBlock("", { name: computePayable ? "the answer" : "the 402 quote" }).replace('<div class="ml-code"', '<div class="ml-code" data-run-out hidden')}
</div>`;
}
export const TOOL_RUN_SCRIPT = () => `<script src="${jsSrc("tool-run.js")}" defer></script>`;
const TOOL_RUN_CSS = `
  .tp-run { margin:var(--sp-1) 0 var(--sp-3); }
  .tp-run[hidden], .tp-run [hidden] { display:none; }
  .tp-run-status { color:var(--muted); font-size:var(--fs-sm); margin:var(--sp-2) 0 0; min-height:1em; }
  .tp-run .ml-code pre { max-height:28em; overflow:auto; }
  .tp-run .ml-code pre.err { color:var(--on-panel-bad); }
  `;

/** The curl example with a credits key in its one header: the call a card buyer makes. */
export function cardCurlExample(baseUrl, tool) {
  const lines = curlExample(baseUrl, tool).split("\n");
  const header = '  -H "Authorization: Bearer a402_YOUR_KEY"';
  if (lines.length === 1) return `${lines[0]} \\\n${header}`;
  return [lines[0], `${header} \\`, ...lines.slice(1)].join("\n");
}

/** The page's curl example (the markdown copy prints the same request: src/tool-markdown.js). */
export function curlExample(baseUrl, tool) {
  const input = tool.discovery?.input ?? {};
  if (tool.method === "GET") {
    return `curl -i "${baseUrl}${tool.path}${exampleQueryString(tool)}"`;
  }
  const body = JSON.stringify(input).replace(/'/g, "'\\''");
  return `curl -i -X ${tool.method} ${baseUrl}${tool.path} \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'`;
}

/** How an object in a tool's example is described in the response table: its
 *  field count and its first names, each whole. At most six names, and as many
 *  as keep the text within 80 characters (the first is always given); the rest
 *  are counted ("and 2 more"), three short words a narrow cell keeps together
 *  on its last line, where a name cut mid-word left one fragment alone. */
const LONE_NAME_CHARS = 12;
export function objectFieldsSample(v, max = 80) {
  const keys = Object.keys(v);
  const head = `${keys.length} field${keys.length === 1 ? "" : "s"}`;
  if (!keys.length) return head;
  const tail = (shown) => (shown < keys.length ? ` and ${keys.length - shown} more` : "");
  let shown = 1;
  while (shown < Math.min(keys.length, 6) && `${head}: ${keys.slice(0, shown + 1).join(", ")}${tail(shown + 1)}`.length <= max) shown += 1;
  // A whole list that would end on one long name leaves that name alone on a
  // narrow cell's last line: count it instead, so the line ends "and 1 more".
  if (shown === keys.length && shown >= 2 && keys[shown - 1].length >= LONE_NAME_CHARS) shown -= 1;
  return `${head}: ${keys.slice(0, shown).join(", ")}${tail(shown)}`;
}

/** What the input schema itself says about one field, as a sentence for the
 *  parameters table: its allowed values, its default, its range or length,
 *  and the value the published example sends. Each fact is read from the
 *  schema, so a page states only what the route enforces or documents. */
export function paramLimits(v, exampleValue) {
  if (!v || typeof v !== "object") return "";
  const e = ledgerEsc;
  const out = [];
  const lit = (x) => `<code>${e(typeof x === "string" ? x : JSON.stringify(x))}</code>`;
  const en = Array.isArray(v.enum) ? v.enum : Array.isArray(v.items?.enum) ? v.items.enum : null;
  if (en && en.length && en.length <= 12) out.push(`One of ${en.map(lit).join(", ")}.`);
  else if (en && en.length > 12) out.push(`One of ${en.length} listed values.`);
  if (v.default !== undefined && v.default !== null && JSON.stringify(v.default).length <= 40) out.push(`Default ${lit(v.default)}.`);
  const lo = v.minimum ?? v.exclusiveMinimum, hi = v.maximum ?? v.exclusiveMaximum;
  if (Number.isFinite(lo) && Number.isFinite(hi)) out.push(`From ${e(String(lo))} to ${e(String(hi))}.`);
  else if (Number.isFinite(lo)) out.push(`At least ${e(String(lo))}.`);
  else if (Number.isFinite(hi)) out.push(`At most ${e(String(hi))}.`);
  // A limit the description already states ("max 500 chars") is not said twice.
  if (Number.isFinite(v.maxLength) && !new RegExp(`\\b${v.maxLength}\\b`).test(String(v.description || ""))) out.push(`Up to ${e(String(v.maxLength))} characters.`);
  if (Number.isFinite(v.maxItems)) out.push(`Up to ${e(String(v.maxItems))} items.`);
  if (typeof v.format === "string") out.push(`Format ${lit(v.format)}.`);
  if (exampleValue !== undefined && exampleValue !== null && typeof exampleValue !== "object" && String(exampleValue).length <= 48 && !en) out.push(`The example sends ${lit(exampleValue)}.`);
  return out.join(" ");
}

// The prose word count scripts/lib/page-words.js (its "tool" mode) budgets (a token with a
// letter or a digit; <code> spans and tags left out), so the lead can size its
// sentence to the room the badge and the meta row leave. A scan, not a pattern:
// it counts and never sanitizes.
/** A fragment without what the page keeps hidden until a control is used: every
 *  element carrying `hidden`, whole. A <section> is kept: a control's own
 *  section is hidden only until its script loads, and is then on the page. */
export function shownAtFirst(html) {
  let s = String(html ?? "");
  const tagRe = /<([a-z][a-z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  for (let m; (m = tagRe.exec(s));) {
    const tag = m[1].toLowerCase();
    if (tag === "section" || !/(?:^|\s)hidden(?=[\s=/]|$)/i.test(m[2].replace(/"[^"]*"|'[^']*'/g, '""'))) continue;
    // To the close tag that matches this one, whatever is nested inside.
    const same = new RegExp(`<(/?)${tag}(?=[\\s>/])`, "gi");
    same.lastIndex = m.index + 1;
    let depth = 1, end = tagRe.lastIndex;
    for (let n; depth > 0 && (n = same.exec(s));) { depth += n[1] ? -1 : 1; if (!depth) end = s.indexOf(">", n.index) + 1; }
    s = `${s.slice(0, m.index)} ${s.slice(end)}`;
    tagRe.lastIndex = m.index;
  }
  return s;
}
function proseWordCount(html) {
  const src = String(html ?? "");
  let text = "", i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { text += src.slice(i); break; }
    text += src.slice(i, lt) + " ";
    if (src.startsWith("<code", lt) && /[\s>]/.test(src.charAt(lt + 5))) {
      const close = src.indexOf("</code>", lt);
      i = close < 0 ? src.length : close + 7;
      continue;
    }
    const gt = src.indexOf(">", lt);
    i = gt < 0 ? src.length : gt + 1;
  }
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w.replace(/&[a-z]+;|&#\d+;/gi, ""))).length;
}

// Where a cut lead may not stop: a bare number or price, and a connecting
// word (article, preposition, conjunction). scripts/lib/tool-page-lead.js
// holds the same two lists for the served pages.
const LEAD_END_NUMBER = /^[$€£]?\d[\d.,:/-]*%?$/;
const LEAD_END_WORD = /^(?:a|an|the|and|or|nor|but|of|on|in|to|for|by|with|from|at|as|via|into|onto|per|than|that|which|its|is|are|plus|over|under|across|between|through|within|without|when|while|if|vs)$/i;
const LEAD_ABBREVIATION = /(?:^|[^a-z])(?:e\.g|i\.e|vs|etc|approx|incl|dept|inc|corp|co|ltd|no|st|u\.s)\.$/i;

/** A sentence fitted to `n` words. A cut is made, in this order, at:
 *  the last sentence end inside the room (the lead then ends with its own
 *  period); the last clause boundary that leaves 8 words or more (a comma,
 *  semicolon, colon or closing bracket, or the word before a spaced dash or
 *  an opening parenthesis), ending "." after a semicolon and "..." otherwise; the last word that passes the same checks.
 *  No cut lands inside an open parenthesis, bracket, brace or quote, on a
 *  number or price, or on a connecting word. A sentence with no boundary in
 *  the room is cut at a word, which scripts/test-tool-page-words.js fails:
 *  that tool sets a `pageSummary` whose first sentence fits. */
function cutWords(text, n) {
  const words = String(text).trim().split(/\s+/);
  if (words.length <= n) return words.join(" ");
  const room = Math.max(3, n);
  const minKeep = Math.min(8, room);
  const bare = (w) => w.replace(/[\s,;:.!?)\]}"'`]+$/g, "").replace(/^[(\[{"'`]+/, "");
  const clean = (w) => { const b = bare(w); return b !== "" && !LEAD_END_NUMBER.test(b) && !LEAD_END_WORD.test(b); };
  let depth = 0, quote = false, tick = false;
  let sentence = -1, clause = -1, clauseEnds = "", word = -1;
  for (let i = 0; i < room; i++) {
    const w = words[i];
    for (const ch of w) {
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === '"') quote = !quote;
      else if (ch === "`") tick = !tick;
    }
    if (depth > 0 || quote || tick || w === "-" || !clean(w)) continue;
    const kept = i + 1;
    if (/[.!?]$/.test(w)) { if (kept >= 4 && !LEAD_ABBREVIATION.test(w)) sentence = kept; continue; }
    if (kept < minKeep) continue;
    word = kept;
    const next = words[i + 1] || "";
    const before = next === "-" || next === "\u2013" || next.startsWith("(");
    if (/[,;:)\]}]$/.test(w) || before) { clause = kept; clauseEnds = before ? "" : w.at(-1); }
  }
  const upTo = (k) => words.slice(0, k).join(" ");
  const trimmed = (k) => upTo(k).replace(/[\s,;:\-.]+$/g, "");
  if (sentence > 0) return upTo(sentence);
  if (clause > 0) return trimmed(clause) + (clauseEnds === ";" ? "." : "...");
  if (word > 0) return trimmed(word) + "...";
  const head = words.slice(0, room);
  while (head.length > 3 && !clean(head.at(-1))) head.pop();
  return head.join(" ").replace(/[\s,;:\-(.]+$/g, "") + "...";
}

/** Lead budget in prose words (scripts/test-tool-page-words.js holds every page to it). */
export const TOOL_LEAD_MAX_WORDS = 45;
/** The prose-word budget of a tool page's body (below the lead, less the
 *  Details paragraph): scripts/test-tool-page-words.js holds every page to it,
 *  and the related tool and guide links are fitted inside it. */
export const TOOL_BODY_MAX_WORDS = 250;
/** The related tools every tool page has room for: a page whose own rules run
 *  long says them shorter (the `tighter` list in toolPage) until these fit. */
export const TOOL_RELATED_MIN = 3;
const GUIDES_SLOT = "<!--tp-guides-->";
const GUIDES_SLOT_END = "<!--tp-column-end-->";
const RELATED_SLOT = "<!--tp-related-->";

// The guides that name a tool, supplied by the server (src/guides.js
// guidesNaming): the guides module sits above this one in the import graph,
// so it is handed in rather than imported. Unset, a tool page lists none.
let toolGuidesProvider = () => [];
export function setToolGuidesProvider(fn) { toolGuidesProvider = typeof fn === "function" ? fn : () => []; }

export function toolPage(baseUrl, tool, related, { computePayable = false, powDifficulty = 0, cacheTtl = null, otherMethodRouted = false, mpp = true } = {}) {
  // MPP rides the shim, which mounts only with MPP_SECRET_KEY: a self-host
  // without it offers x402 alone, so the page names only the rails it has.
  const orMpp = mpp ? " or MPP" : "";
  // Whether a credits key pays this route: never one that buys from an
  // outside seller or is bound to a wallet's identity. The site's credits
  // links follow it, so such a page offers credits nowhere.
  const creditsPay = !(tool.identityBound || paysThirdParty(tool));
  // Named first wherever the page says how to pay, while credits are on sale.
  const byCard = creditsPay && creditsSalesEnabled();
  // Paid from a prepaid credits key only (the def's creditsOnly): the page
  // names no wallet payment and shows no wallet code.
  const creditsOnly = tool.creditsOnly === true;
  // "Pay with your wallet" (WALLET_PAY_BUTTON, off by default), under the card.
  // "Run it here" on credits opens the page; the wallet's control is then the
  // second way, so it does not repeat the card's words.
  const creditsRun = creditsRunHtml(tool, { isFree: computePayable, sales: byCard });
  // One "Run it here" block near the top: where the credits form stands, the
  // wallet button joins it (one set of inputs, the card button first); where
  // it does not, the wallet form stands in the same place.
  const walletPay = creditsOnly ? "" : walletPayHtml(tool, { computePayable, byCard: byCard && !creditsRun, price: priceWords(tool).short, embed: Boolean(creditsRun) });
  const runHere = creditsRun && walletPay ? creditsRun.replace(/<\/section>\s*$/, () => `${walletPay}\n</section>`) : creditsRun || walletPay;
  const e = ledgerEsc;
  const title = toolTitle(tool);
  const canonical = `${baseUrl}/tools/${tool.slug}`;
  const catLabel = CATEGORIES[tool.category]?.label ?? tool.category;
  const catHref = `/tools/category/${tool.category}`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Tools", "/tools"], [catLabel, catHref], [tool.name, `/tools/${tool.slug}`]]);
  const pw = priceWords(tool);
  const schema = tool.discovery?.inputSchema || {};
  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const example = tool.discovery?.output?.example;
  const captured = tool.discovery?.output?.captured || null;
  const input = tool.discovery?.input ?? {};
  // A tool that names its only networks (`onlyNetworks`, e.g. decide-execute:
  // Base) is offered on exactly those (payments.js acceptsForItem), so the page
  // names them (railsOrFor) rather than "EVM chains".
  const evmOnly = x402EvmOnly(tool);
  const binaryTypes = binaryTypesOf(tool);
  const hasOnly = Array.isArray(tool.onlyNetworks) && tool.onlyNetworks.length > 0;
  const evmOne = hasOnly ? railsOrFor(tool) : "USDC on an EVM chain";
  const isPack = tool.category === "skill-pack";
  // The paid-call snippet caps each payment at this tool's own highest price.
  const spendCap = displayPrice(`$${tool.quoteRange && Number.isFinite(tool.quoteRange.maxUsd) ? tool.quoteRange.maxUsd : priceUsdOf(tool)}`);
  const packSlug = isPack ? tool.slug.replace(/^skill-/, "") : null;

  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "WebAPI",
      name: `Agent402 ${tool.name}`,
      url: canonical,
      description: tool.description,
      documentation: `${baseUrl}/openapi.json`,
      provider: siteOrgRef(baseUrl),
      offers: {
        "@type": "Offer",
        // A list price that is a floor no served request pays (tts, tts-hd:
        // src/quoted-from.js) is not an offer: the least real quote is.
        price: (leastServedUsdOf(tool) > priceUsdOf(tool) ? fromPriceLabel(tool) : tool.price).replace("$", ""),
        priceCurrency: "USD",
        description: creditsOnly ? `${pw.long}, paid from a prepaid credits key only.` : `${pw.long}, paid ${byCard ? "by card with a prepaid credits key, or " : ""}over x402 in ${railsOrFor(tool)}${orMpp}. ${noSignupSentence("No signup, no API key.")}${computePayable ? " Or free with proof-of-work (no wallet)." : ""}`,
      },
    },
    crumbs.ld,
  ];

  // --- How this tool is paid (the first line under "Errors and behavior").
  // A quoted route says its range here, once.
  const payWhat = tool.quoteRange ? `per request (${displayPrice(fromPriceLabel(tool))} to $${tool.quoteRange.maxUsd}, quoted from this body)` : pw.long;
  const payHow = evmOnly
    ? `Pay ${payWhat} over x402 with ${evmOne}${tool.longRunning ? orMpp : ""}`
    : `Pay ${payWhat} over x402${orMpp}`;
  // A binary tool's example is a note about the bytes, not a response shape.
  const outKeys = !binaryTypes && example && typeof example === "object" && !Array.isArray(example) ? Object.keys(example) : [];
  const binaryPhrase = binaryTypes ? `raw bytes, not JSON, with <code>Content-Type</code> ${listWords(binaryTypes.map((t) => `<code>${ledgerEsc(t)}</code>`))}` : "";
  // The lead is the tool's first sentence; the rest of its description is the
  // Details section. A trailing query hint ("?q=inflation&rows=10") repeats the
  // parameters table and the example request, so neither shows it.
  const dropQueryHint = (t) => t.replace(/(?:\s*Query params?:)?\s*\?[A-Za-z_][\w-]*=\S*(?:\s+\(optional\))?\.?$/, "").trim();
  // A tool with a pageSummary (a shorter text for this page only) shows it
  // here; every listing and the meta description keep the full description.
  // Each source credit the catalog put in the description (attribute() in
  // src/data-attribution.js) ends the summary too.
  const credits = tool.pageSummary ? ATTRIBUTION_TAILS.filter((c) => String(tool.description || "").includes(c) && !String(tool.pageSummary).includes(c)) : [];
  const pageText = tool.pageSummary ? [String(tool.pageSummary).trim(), ...credits].join(" ") : tool.description;
  const descFlat = String(pageText).replace(/\s+/g, " ").trim();
  const leadFull = firstSentence(pageText);
  const restShown = dropQueryHint(descFlat.slice(leadFull.length).trim());
  // --- Parameters table from the input schema, plus accepted alternative names.
  const aliasFor = (name) => {
    const alts = PARAM_ALIASES[name];
    if (!alts || !required.includes(name)) return [];
    return alts.filter((a) => !(a in props));
  };
  // A hash or address typed in a description (an unbroken run of more than 24
  // letters and digits) is marked, so it breaks where the column ends instead
  // of setting the column's width (.tp-hash). The text is unchanged.
  const hashSpans = (escaped) => escaped.replace(/(^|[^A-Za-z0-9&;])([A-Za-z0-9]{25,})(?![A-Za-z0-9;])/g, '$1<span class="tp-hash">$2</span>');
  const paramRows = Object.entries(props).map(([k, v]) => {
    const req = required.includes(k);
    const alts = aliasFor(k);
    const altNote = alts.length ? ` <span style="color:var(--faint);">Also accepted as ${alts.map((a) => `<code>${e(a)}</code>`).join(", ")}.</span>` : "";
    const limits = paramLimits(v, input[k]);
    const limitNote = limits ? ` <span style="color:var(--faint);">${limits}</span>` : "";
    // A description with no closing mark gets its period where a note follows it ("...URL to render. Also accepted as ...").
    const descText = String(v.description ?? "").trim();
    const desc = descText && (altNote || limitNote) && !/[.!?:;]$/.test(descText) ? `${descText}.` : descText;
    return `<tr><td><code>${e(k)}</code></td><td>${e(schemaType(v))}</td><td>${req ? "yes" : "no"}</td><td>${hashSpans(e(desc))}${altNote}${limitNote}</td></tr>`;
  }).join("\n");

  // --- Response fields from the documented example (same derivation as /openapi.json).
  const respSchema = responseSchemaFor(tool.path, example, tool.discovery?.output?.optional);
  const respRequired = new Set(respSchema.required || []);
  const optionalOut = !binaryTypes && tool.discovery?.output?.optional && typeof tool.discovery.output.optional === "object" ? Object.entries(tool.discovery.output.optional).filter(([k]) => !outKeys.includes(k)) : [];
  const respRows = [...outKeys.map((k) => {
    const v = example[k];
    let sample = typeof v === "string" ? v : v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? `${v.length} item${v.length === 1 ? "" : "s"} in the example` : null;
    if (sample === null) sample = objectFieldsSample(v);
    else if (sample && sample.length > 80) sample = sample.slice(0, 77) + "...";
    // A string of several lines (a report, a document) is quoted as the literal it is, not set as running text.
    // An expression (a call such as sha256(...)) in one sentence is quoted as code too.
    const literal = typeof v === "string" && (v.includes("\n") || (/[A-Za-z_$][\w$]*\([^()]*/.test(v) && /[=;]/.test(v) && !/[.!?]\s+[A-Z]/.test(v)));
    return `<tr><td><code>${e(k)}</code></td><td>${e(exampleValueType(v))}</td><td>${respRequired.has(k) ? "yes" : "no"}</td><td>${literal ? `<code>${e(sample ?? "")}</code>` : e(sample ?? "")}</td></tr>`;
  }), ...optionalOut.map(([k, v]) => `<tr><td><code>${e(k)}</code></td><td>${e(String(v?.type || ""))}</td><td>no</td><td>${e(String(v?.description || ""))}</td></tr>`)].join("\n");

  // --- Errors and behavior: one line per fact, only facts that hold for this tool.
  const facts = [];
  // [as written, shorter]: the sentences a page over its word budget says in
  // fewer words, in the order they are tried, what the page or its links say
  // elsewhere first. A charging rule is dropped only where the page states it in other words.
  const tighter = [];
  const inputErrorBody = "<code>error</code>, <code>tool</code>, <code>expected</code>, <code>required</code> and <code>example</code>";
  if (isPack) {
    facts.push(`Arguments left out take the pack's defaults. The call succeeds when at least one step does; a run where every step fails is refused (400 when the input caused it, 502 otherwise).`);
  } else if (required.length) {
    facts.push(`Required: ${codeList(required, 6)}; a rejected input answers 4xx with ${inputErrorBody}.`);
  } else if (Object.keys(props).length) {
    facts.push(`Every field is optional; a rejected input answers 4xx with ${inputErrorBody}.`);
  } else {
    facts.push(`No input: any request to ${e(tool.path)} runs the tool.`);
  }
  // Settlement on failure, per rail this route offers, stated for this route:
  // x402, MPP evm and card settle only after an under-400 answer and a credits
  // key is debited only on a 200; the settle-first sentence is added only on a
  // route that may settle first (def.settlesFirst); a Tempo PUSH credential is
  // a transfer already on chain before the tool runs (src/mpp-tempo.js), so a
  // failure there is a refund owed (src/tempo-push-debts.js).
  const tempoHere = tempoOfferedFor(tool) && !!tempoDiscoveryInfo();
  const creditsPayHere = creditsOnly || !(tool.identityBound || paysThirdParty(tool));
  const notCharged = creditsOnly ? ["a credits key"] : ["x402", ...(mpp ? ["MPP"] : []), ...(creditsPayHere ? ["a credits key"] : [])];
  // A job's payment settles on its answer: said in the same line, so the
  // settle-first sentence (only on a route that may settle first) follows
  // both claims once. A slow route's description already states its run time
  // and the wait header (server.js runTimeNote), so the line keeps to the job;
  // a pageSummary carries no such note, so the line states both.
  const runStated = /Prefer: wait=/.test(descFlat);
  const waitPart = tool.runSeconds && !runStated
    ? ` It takes up to ${e(String(tool.runSeconds))} seconds${needsAsyncOrWait(tool.asyncProfile) ? `; or send <code>Prefer: wait=${e(String(tool.runSeconds))}</code> and keep the connection open (a paid call with neither header is refused <code>400</code>)` : ", or keep the connection open that long"}.`
    : "";
  const jobPart = tool.runSeconds || tool.asyncProfile
    ? ` <code>Prefer: respond-async</code> answers <code>202</code> with a job link to poll (<code>GET /api/jobs/{id}</code>), and its payment settles only when the answer is ready${tempoHere ? JOB_PUSH_EXCEPTION : ""}.${waitPart}`
    : "";
  facts.push(`${e(routeFailedCallLine({ rails: notCharged }))}${jobPart}${e(settleFirstClause(tool))}${tempoHere ? ` ${e(TEMPO_PUSH_SHORT)}` : ""}`);
  const creditsLine = tool.identityBound ? "" : paysThirdParty(tool) ? " It buys from an outside seller with our wallet, so prepaid credits and cards do not pay it." : (creditsSalesEnabled() ? " A prepaid card-credits key (<code>Authorization: Bearer a402_...</code>) also pays it." : " A card-credits key issued earlier (<code>Authorization: Bearer a402_...</code>) also pays it.");
  // While credits are on sale and pay this tool, the card route is named first
  // and the wallet wires after it; otherwise the line reads as it did.
  const cardPays = !computePayable && byCard;
  const payHead = `Pay ${payWhat}`;
  const cardFirst = `${e(payHead)} by card with a prepaid credits key (<code>Authorization: Bearer a402_...</code>), or from a wallet${e(payHow.slice(payHead.length))}`;
  if (creditsOnly) facts.unshift(`${e(payHead)} from a prepaid credits key only (<code>Authorization: Bearer a402_...</code>); it takes no wallet payment and has no free proof-of-work tier.`);
  else if (computePayable) facts.unshift(`${byCard ? cardFirst : e(payHow)}, or free with proof-of-work; this tool makes no network call.`);
  else if (cardPays && tool.modelBacked) facts.unshift(`${cardFirst}. Model-backed, with no free proof-of-work tier; the same input can give a different result.`);
  else if (cardPays) facts.unshift(`${cardFirst}. No free proof-of-work tier: this tool ${WALLET_ONLY_POLICY_REASON.has(tool.slug) ? e(WALLET_ONLY_POLICY_REASON.get(tool.slug)) : "reaches the network or stored state"}.`);
  else if (tool.modelBacked) facts.unshift(`${e(payHow)}. Paid, model-backed: no proof-of-work tier; the same input can give a different result.${creditsLine}`);
  else facts.unshift(`${e(payHow)}. No free proof-of-work tier: this tool ${WALLET_ONLY_POLICY_REASON.has(tool.slug) ? e(WALLET_ONLY_POLICY_REASON.get(tool.slug)) : "reaches the network or stored state"}.${creditsLine}`);
  // A free-tier tool is never model-backed today; if one were, it still says so.
  if (tool.modelBacked && computePayable) facts.push(`Model-backed: the answer is generated by a model, so the same input can produce a different result.`);
  // G.S. 105-164.7(2): a tax-included price is shown with a statement saying so.
  if (ncTaxableKind(tool.slug) && isHostedService(baseUrl)) facts.push(`Sales tax: the price includes North Carolina sales tax for a card buyer billed to a North Carolina address.`);
  if (tool.identityBound) facts.push(`Identity-bound: results are keyed to the paying wallet, so only EVM x402 payments are accepted; credits keys and Tempo are refused.`);
  else if (tool.longRunning) {
    // Read from the offers this route's 402 carries (mppOffersFor), so the
    // sentence names exactly what a buyer can pay with here.
    const lrMpp = mpp ? mppRailsPhrase(mppOffersFor({ priceUsd: priceUsdOf(tool), identityBound: false, longRunning: true })) : "";
    facts.push(`Long-running: x402 is offered on EVM chains only${lrMpp ? ` and MPP on ${e(lrMpp)}` : ""}; Tempo is not offered.`);
  }
  // MPP sessions (src/mpp-sessions.js), where this route's 402 carries one.
  if (mpp && mppSessionRouteOffers(tool, priceUsdOf(tool)).length) facts.push(`MPP session: pay this tool from one deposit in a payment channel on Tempo, with a signed voucher per call and no transaction per call (<a href="/guides/${MPP_SESSIONS_GUIDE_SLUG}">how sessions work</a>). A call is counted against the channel only on ${SUCCESS_ANSWER}.`);
  if (tool.judgedChoice && toolJudgeEnabled()) facts.push(`A judgment model picks among the shortlisted tools; the chosen tool runs unchanged, so the answer is the tool's own.`);
  if (tool.quoteRange && tool.quoteFormula) facts.push(`The quote is ${e(tool.quoteFormula)}.`);
  if (isMeteredChatSlug(tool.slug)) {
    facts.push(e(meteredTimeoutSentence()));
    tighter.push([e(meteredTimeoutSentence()), e(meteredTimeoutShort())]);
  }
  // The tier rule in one line (the whole note is on /api/pricing and /openapi.json).
  if (typeof tool.tierQuote === "function") facts.push(`A body naming another flat tier's model is quoted and served at that tier's price; the answer names it in <code>agent402_tier</code>.`);
  if (cacheTtl) facts.push(`Cached: an identical request within ${e(fmtTtl(cacheTtl))} is answered from cache with <code>X-Cache: hit</code> and an <code>Age</code> header (data age in seconds); a JSON answer keeps its original <code>fetchedAt</code> and adds <code>cached: true</code>.`);
  // The method alias (server.js) runs only when no catalog route of the other
  // method shares this path: /api/memory has both, so neither page says it.
  if (!otherMethodRouted) {
    facts.push(tool.method === "GET"
      ? `A <code>POST</code> with a JSON body is served as this GET.`
      : `A bodyless <code>GET</code> or <code>HEAD</code> returns the same 402 quote.`);
  }
  // The replay cache holds an answer, a file included (src/idempotency-files.js),
  // up to IDEM_MAX_BODY_BYTES (past the inline bound, by reference on disk:
  // src/idempotency-large.js); a stream is never replayed.
  const fileReplay = " This tool answers with a file, and a file is kept only for a call that carried a key: send one.";
  facts.push(`An <code>Idempotency-Key</code> header replays the first 200 uncharged for 10 minutes to the same input and ${e(keyedReplayShort(computePayable, creditsPayHere))} (<a href="${KEYED_REPLAY_RULES_PATH}">${e(KEYED_REPLAY_RULES_LABEL)}</a>), up to ${e(IDEM_MAX_BODY_LABEL)}${String(tool.path).startsWith("/v1/") ? ", unless streamed" : ""}.${binaryTypesOf(tool) ? fileReplay : ""}`);

  const replayFull = facts[facts.length - 1];
  tighter.push(
    [" Only a call that succeeds comes off the balance.", ""],
    ["These are a wallet's steps. ", ""],
    ...(evmOnly && tool.longRunning && !hasOnly ? [[` over x402 with ${e(evmOne)}`, " over x402"]] : []),
    [fileReplay, " A file is kept only for a call with a key: send one."],
    [", from your AI app. No wallet needed.", ". No wallet needed."],
    [`Buy prepaid credits by ${e(creditsPayPhrase())}</a> and send the key in this header.`, "Buy prepaid credits</a> and send the key in this header."],
    // The rules in full are one link away.
    [replayFull.replace(fileReplay, ""), `An <code>Idempotency-Key</code> header replays the first 200 uncharged for 10 minutes${String(tool.path).startsWith("/v1/") ? ", unless streamed" : ""} (<a href="${KEYED_REPLAY_RULES_PATH}">${e(KEYED_REPLAY_RULES_LABEL)}</a>).`],
    ["Model-backed, with no free proof-of-work tier; the same", "Model-backed, with no free tier; the same"],
    [`<p class="tp-sub">A 200 carries ${binaryPhrase}: the file itself.</p>`, `<p class="tp-sub">A 200 carries raw bytes, not JSON (${(binaryTypes || []).map((t) => `<code>${e(t)}</code>`).join(", ")}).</p>`],
    [" with <code>X-Cache: hit</code> and an <code>Age</code> header (data age in seconds); a JSON answer keeps its original <code>fetchedAt</code> and adds <code>cached: true</code>.", " with <code>X-Cache: hit</code> and an <code>Age</code> header."],
    ["\n  <p class=\"tp-sub\">By card there is nothing to sign.</p>", ""],
    ["<li>A bodyless <code>GET</code> or <code>HEAD</code> returns the same 402 quote.</li>\n", ""],
  );

  // --- MCP usage.
  const mcpArgs = JSON.stringify({ slug: tool.slug, params: input }, null, 2);
  const mcpNote = computePayable
    ? `Hosted connector (<code>${e(baseUrl)}/mcp</code>): free, limited to ${FREE_TIER_LIMITS_WORDS}. Stdio package: <code>npx -y agent402-mcp@${AGENT402_MCP_VERSION}</code>.`
    : creditsOnly ? `${byCard && creditsConnectorOn() ? "" : `Hosted connector (<code>${e(baseUrl)}/mcp</code>): send your credits key as its bearer token. `}Stdio package (<code>npx -y agent402-mcp@${AGENT402_MCP_VERSION}</code>): pays from <code>AGENT402_CREDITS_KEY</code> (prepaid credits).`
    : `Hosted connector (<code>${e(baseUrl)}/mcp</code>): paid in the call. Stdio package (<code>npx -y agent402-mcp@${AGENT402_MCP_VERSION}</code>): pays from ${tool.identityBound || paysThirdParty(tool) ? "a wallet" : creditsSalesEnabled() ? "<code>AGENT402_CREDITS_KEY</code> (prepaid credits) or a wallet" : "a wallet or an <code>AGENT402_CREDITS_KEY</code> issued earlier"}.`;

  const aliases = (Array.isArray(tool.aliases) ? tool.aliases : []).filter((a) => a && a !== tool.slug);
  const tagsLine = (tool.tags || []).length ? (tool.tags || []).slice(0, 8).map((t) => `<code>${e(t)}</code>`).join(" ") : "";

  // Related tools and the packs that hold this tool: linked names only (each
  // page carries its own description and price).
  // A long name's trailing parenthetical rides in the link title, not its text.
  const shortName = (n) => { const s = String(n); const t = s.length > 24 ? s.replace(/\s*\([^()]*\)\s*$/, "").trim() : s; return t || s; };
  const relatedLink = (t) => { const n = shortName(t.name); return `<li><a href="/tools/${e(t.slug)}"${n !== t.name ? ` title="${e(t.name)}"` : ""}>${e(n)}</a></li>`; };
  const relatedSection = (list) => (list.length ? `<h2 class="tp-h2">Related tools</h2>
  <ul class="tp-links">${list.map(relatedLink).join("")}</ul>` : "");
  const inPacks = SKILL_PACKS.filter((p) => (p.toolSlugs || []).includes(tool.slug));
  const PACKS_SHORT = 4;
  const packsList = (packs) => (packs.length ? `<h2 class="tp-h2">Part of these workflows</h2>
  <ul class="tp-links">${packs.map((p) => `<li><a href="/skills/${e(p.slug)}">${e(p.title)}</a></li>`).join("")}</ul>` : "");
  const packsHtml = packsList(inPacks);

  // The guides whose text names this tool's route or page: the worked
  // examples a reader of the tool can follow.
  const inGuides = toolGuidesProvider(tool) || [];
  const guideSection = (list) => (list.length
    ? `<h2 class="tp-h2">Guides that use this tool</h2>
  <ul class="tp-links">${list.map((g) => `<li><a href="/guides/${e(g.slug)}">${e(g.title)}</a></li>`).join("")}</ul>`
    : "");

  // The label sits on the dark panel, so it takes the panel accent (lit) for both methods.
  const methodColor = "var(--accent-lit)";

  // The H1 wraps balanced: tool names run from 3 chars ("hex") to 50+, and a
  // long name takes two even lines instead of an ellipsis, so the page's own
  // title is always whole. A JS comment, not a CSS one: the CSS block is served.
  // The container takes the 16px phone gutter (DESIGN.md "Layout") by its own
  // rule: the shared one matches a container set inline, and this one is a class.
  // The badge's panel pads an inner row: the row clips the dot of the item
  // that starts a line (sepRowCss), which a padded box would still show.
  // A hash typed in a parameter's description (.tp-hash) breaks where the
  // column ends, so one long token never sets the column's width: whole when
  // a line holds it, and on a phone filling each line from the sentence on.
  const TOOL_PAGE_CSS = `
  .tp-wrap { max-width:1180px; margin:0 auto; padding:var(--sp-8) var(--sp-6); }
  .tp-h1 { font-family:var(--font-body); font-weight:800; font-size:var(--fs-3xl); line-height:1; letter-spacing:-.02em; margin-bottom:var(--sp-2); text-wrap:balance; }
  @media (max-width:640px){ .tp-h1 { font-size:var(--fs-2xl); line-height:1.1; } }
  /* A tool name is a label: on a narrow phone it takes the next step down, so a long name with its tier or wire in
     parentheses sets in two lines, never a word a line. */
  @media (max-width:420px){ .tp-h1 { font-size:var(--fs-xl); line-height:1.15; } }
  @media (max-width:600px){ .tp-wrap { padding-left:var(--sp-4); padding-right:var(--sp-4); } }
  .tp-badge { display:inline-block; max-width:100%; background:var(--panel); color:var(--on-panel); font-family:var(--font-mono); font-size:var(--fs-sm); padding:var(--sp-2) var(--sp-4); margin:var(--sp-2) 0 var(--sp-1); }
  .tp-badge-row { display:flex; flex-wrap:wrap; row-gap:var(--sp-1); }
  .tp-badge-row > span { white-space:nowrap; }
  ${sepRowCss(".tp-badge-row", 8, { balance: true })}
  .tp-badge-row > span::before { color:var(--on-panel-dim); }
  .tp-sub { color:var(--muted); font-size:var(--fs-lg); line-height:1.6; max-width:var(--measure); }
  .tp-lead { color:var(--ink); font-size:var(--fs-lg); line-height:1.6; max-width:var(--measure); margin:var(--sp-3h) 0 var(--sp-1); }
  /* On a phone the lead is balanced (as the home lead is), so a list of names never leaves one alone on its last line. */
  @media (max-width:600px){ .tp-lead {   } }
  .tp-sub code, .tp-lead code, .tp-facts code { background:var(--card); border:1px solid var(--hairline); font-family:var(--font-mono); padding:var(--sp-0h) var(--sp-1); font-size:var(--fs-code-inline);border-radius:var(--radius); }
  .tp-h2 { font-weight:700; font-size:var(--fs-xl); margin:var(--sp-7) 0 var(--sp-2); letter-spacing:-.01em; }
  .tp-table { border-collapse:collapse; width:100%; font-size:var(--fs-md); }
  .tp-table td, .tp-table th { border:1px solid var(--hairline); padding:var(--sp-2) var(--sp-3); text-align:left; vertical-align:top; }
  .tp-table th { background:var(--card); }
  /* On a phone a row is a card: its short cells (name, type, required) on one line, and its long last cell (a description,
     or the example's value) the full width under them, so a sentence or a list of field names is never kept to a quarter
     of the screen. */
  @media (max-width:600px){
    .tp-table, .tp-table > tbody { display:block; }
    /* A wrapping row, not a grid: a grid track sized by max-content took the unwrapped width of the long cell that
       spanned it (a table thousands of px wide in its scroller) and left the name's track so narrow that the name was
       drawn over the type. Here each short cell keeps its own width, a name too long for the line takes the next one,
       and the long cell is a full line that wraps (its reading-width floor is for a table that scrolls, not a card). */
    .tp-table tr { display:flex; flex-wrap:wrap; border:1px solid var(--hairline); border-top:0; }
    .tp-table tr:first-child { border-top:1px solid var(--hairline); }
    .tp-table td, .tp-table th { border:0; min-width:0; max-width:100%; overflow-wrap:break-word; }
    .tp-table tr > :last-child { flex:0 0 100%; min-width:0 !important; border-top:1px solid var(--hairline); }
    .tp-table th { background:none; }
    .tp-table tr:first-child { background:var(--card); }
  }
  .tp-hash { overflow-wrap:anywhere; }
  @media (max-width:600px){ .tp-hash { word-break:break-all; } }
  .tp-tw { overflow-x:auto; }
  .tp-wrap .ml-code { margin:var(--sp-3) 0; }
  /* Target size (DESIGN.md): a link that is not inside a sentence is at least 24px tall. */
  .tp-meta a, .tp-links a { display:inline-block; padding:var(--sp-1) 0; }
  /* Linked names in a two-column list (one column on a phone); a last name left alone takes the row. */
  .tp-links { list-style:none; padding:0; margin:var(--sp-3) 0 0; display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--sp-2) var(--sp-3); }
  .tp-links li { background:var(--card); border:1px solid var(--hairline); border-radius:var(--radius); padding:var(--sp-1) var(--sp-3); min-width:0; overflow-wrap:break-word; }
  .tp-links li:last-child:nth-child(odd) { grid-column:1/-1; }
  @media (max-width:600px){ .tp-links { grid-template-columns:minmax(0,1fr); } }
  .tp-links a { color:var(--accent); font-weight:700; font-size:var(--fs-base); text-decoration:none; text-wrap:balance; }
  .tp-free { display:inline-block; background:var(--ok); color:var(--paper); font-weight:700; font-size:var(--fs-2xs); letter-spacing:.02em; padding:var(--sp-0h) var(--sp-2); font-family:var(--font-mono); vertical-align:middle; }
  .tp-facts { color:var(--muted); font-size:var(--fs-base); line-height:1.65; max-width:var(--measure); padding-left:var(--sp-4h); }
  .tp-facts li { margin-bottom:var(--sp-1); }
  .tp-meta { display:flex; flex-wrap:wrap; gap:var(--sp-1) var(--sp-4h); color:var(--faint); font-size:var(--fs-sm); font-family:var(--font-mono); margin-top:var(--sp-2); }
  .tp-meta > span { white-space:nowrap; }
  .tp-meta > .tp-tags { white-space:normal; display:flex; flex-wrap:wrap; gap:var(--sp-1) var(--sp-2); align-items:baseline; }
  .tp-tags > * { white-space:nowrap; }
  `;

  // The price line names card credits only while they are on sale and pay
  // this route (creditsPay); a wallet pays every route.
  const cardLink = `<a class="tp-card-path" href="/credits" style="color:var(--on-panel);">card</a>`;
  const badgeHtml = `<div class="tp-badge ml-ph-meta"><div class="tp-badge-row">${
    computePayable
      ? `<span><span class="tp-free">FREE</span> <span style="color:var(--on-panel-dim);">with proof-of-work</span></span><span style="color:var(--on-panel-muted);">or ${e(pw.short)} ${byCard ? `by ${cardLink} or USDC` : "in USDC"}</span>`
      : `<span style="color:var(--on-panel);">${e(pw.long)}</span><span style="color:var(--on-panel-dim);">${creditsOnly ? (byCard ? `${cardLink} only` : "prepaid credits only") : byCard ? `${cardLink} or x402` : "USDC via x402"}</span>`
  }<span><code style="color:${methodColor};background:transparent;font-size:var(--fs-sm);">${e(tool.method)}</code> <code style="color:var(--on-panel-muted);background:transparent;font-size:var(--fs-sm);">${e(tool.path)}</code></span>${
    cacheTtl ? `<span style="color:var(--on-panel-dim);" title="Server caches identical responses for ${e(fmtTtl(cacheTtl))}.">Cached ${e(fmtTtl(cacheTtl))}</span>` : ""
  }</div></div>`;
  const metaHtml = `<div class="tp-meta"><span>Category: <a href="${e(catHref)}" style="color:var(--accent);">${e(catLabel)}</a></span>${tagsLine ? `<span class="tp-tags"><span>Tags:</span> ${tagsLine}</span>` : ""}${aliases.length ? `<span class="tp-tags"><span>Also found as:</span> ${aliases.slice(0, 6).map((a) => `<code>${e(a)}</code>`).join(" ")}</span>` : ""}${isPack ? `<span><a href="/skills/${e(packSlug)}" style="color:var(--accent);">Pack overview</a></span>` : ""}</div>
  <p style="margin:var(--sp-4) 0 0;">${computePayable
    ? `<a class="btn btn-secondary btn-sm ml-cta" href="/playground?slug=${e(tool.slug)}" rel="nofollow">Try in playground →</a>`
    : `<a class="btn btn-secondary btn-sm ml-cta" href="${e(NAV_PRIMARY_ACTION.href)}">${e(NAV_PRIMARY_ACTION.label)} →</a>`}</p>`;
  // The address to paste into an AI app: the credits connector while the
  // connector sign-in is on and credits pay this route (it signs in by email
  // and pays from card credits), else the hosted connector. A proof-of-work
  // tool is free on the hosted connector (the note below says so), so its
  // page never sends the reader to the paid sign-in.
  const connectUrl = `${baseUrl}${!computePayable && creditsPay && creditsConnectorOn() ? CREDITS_CONNECTOR_PATH : "/mcp"}`;
  // It opens the first section, the MCP client's call to this tool under it.
  const connectHtml = `<h2 class="tp-h2 tp-connect">In your AI app</h2>
  ${codeBlock(connectUrl, { name: "the connector address", style: "max-width:560px" })}
  ${codeBlock(`catalog.call ${mcpArgs}`, { name: "the MCP call" })}
  <p class="tp-sub">${cardPays && creditsConnectorOn() ? mcpNote.replace(/^Hosted connector/, '<a href="/paid-mcp-tools">Hosted connector</a>') : mcpNote}</p>`;
  // The lead is the first sentence, cut to the words the badge and the meta
  // row leave; a cut sentence is given whole under Details. The connector
  // address is the first section, so it counts in the body, not the lead.
  const leadRoom = Math.max(8, TOOL_LEAD_MAX_WORDS - proseWordCount(badgeHtml) - proseWordCount(metaHtml));
  const leadShown = cutWords(leadFull, leadRoom);
  const leadCut = leadShown !== leadFull.trim().split(/\s+/).join(" ");
  const aboutText = leadCut ? dropQueryHint(descFlat) : restShown;
  const aboutHtml = aboutText || namesEdgar(tool)
    ? `<h2 class="tp-h2">Details</h2>
  ${aboutText ? `<p class="tp-sub tp-about">${e(aboutText)}</p>` : ""}
  ${namesEdgar(tool) ? `<p class="tp-mark-notice" style="font-size:var(--fs-xs);color:var(--faint);margin:var(--sp-2) 0 0;max-width:var(--measure);">${e(EDGAR_MARK_NOTICE)}</p>` : ""}`
    : "";

  const bodyNoGuides = `<div class="tp-wrap">
  ${crumbs.nav}
  <h1 class="tp-h1" title="${e(tool.name)}">${e(tool.name)}</h1>
  ${badgeHtml}
  <p class="tp-lead">${e(leadShown)}</p>
  ${metaHtml}${runHere ? `\n  ${runHere}` : ""}
  ${connectHtml}
  ${FOLD_MARKER}

  ${aboutHtml}

  <h2 class="tp-h2">Parameters</h2>
  ${paramRows ? `<div class="tp-tw"><table class="tp-table"><tr><th>Name</th><th>Type</th><th>Required</th><th>Description</th></tr>${paramRows}</table></div>` : `<p class="tp-sub">${e(tool.name)} takes no parameters.</p>`}

  ${
    computePayable
      ? `<h2 class="tp-h2">Free call, no wallet</h2>
  <p class="tp-sub">Fetch a challenge, solve its sha256 puzzle (${e(String(powDifficulty))} leading zero bits), resend with <code>X-Pow-Solution</code>.</p>
  ${codeBlock(`import { createHash } from "node:crypto";
const lz = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
const c = await (await fetch("${baseUrl}/api/pow/challenge?slug=${tool.slug}")).json();
let n = 0;
while (lz(createHash("sha256").update(c.challenge + ":" + n).digest()) < c.difficulty) n++;
await fetch("${powSnippetRequest(baseUrl, tool).url}", { method: "${tool.method}", headers: { "X-Pow-Solution": c.token + ":" + n${tool.method === "POST" ? ', "Content-Type": "application/json"' : ""} }${tool.method === "POST" ? `, body: JSON.stringify(${JSON.stringify(input)})` : ""} });`, { name: "the proof-of-work call" })}
  <p class="tp-sub">Python:</p>
  ${codeBlock(pythonExample(baseUrl, tool, { computePayable }), { name: "the Python proof-of-work call" })}`
      : ""
  }

  <h2 class="tp-h2">Example request</h2>
  ${codeBlock(curlExample(baseUrl, tool), { name: "the request" })}
  ${toolRunHtml(tool, { computePayable })}

  ${creditsOnly ? "" : `<h2 class="tp-h2">Watch a call get paid</h2>
  ${paidCallFigure({ method: tool.method, path: tool.path, price: pw.short, chains: x402RailsFor(tool).length === 1 ? railsOrFor(tool) : x402RailsFor(tool).length })}${cardPays && !(walletPay && !creditsRun) ? `
  <p class="tp-sub">${walletPay ? "" : "These are a wallet's steps. "}By card there is nothing to sign.</p>` : ""}`}

  <h2 class="tp-h2">Example response</h2>
  ${binaryTypes
    ? `<p class="tp-sub">A 200 carries ${binaryPhrase}: the file itself.</p>`
    : `${codeBlock(JSON.stringify(example ?? {}, null, 2), { name: "the response" })}${captured ? `\n  <p class="tp-sub tp-captured">${e(captureNote(captured))}</p>` : ""}`}
  ${respRows ? `<div class="tp-tw"><table class="tp-table"><tr><th>Field</th><th>Type</th><th>Always present</th><th>In the example</th></tr>${respRows}</table></div>` : ""}

  <h2 class="tp-h2">Errors and behavior</h2>
  <ul class="tp-facts">${facts.map((f) => `<li>${f}</li>`).join("\n")}</ul>

${cardPays ? `<h2 class="tp-h2">Paid call by card (curl)</h2>
  ${codeBlock(cardCurlExample(baseUrl, tool), { name: "the call paid by card" })}
  <p class="tp-sub">${creditsRun || walletPay ? `Send your <a href="/credits">credits key</a> <a href="/pay-per-call-api">in this header</a>.` : `<a href="/credits">Buy prepaid credits by ${e(creditsPayPhrase())}</a> and <a href="/pay-per-call-api">send the key in this header</a>.`} Only a call that succeeds comes off the balance.</p>

  ` : ""}${creditsOnly ? "" : `<h2 class="tp-h2">Paid call ${cardPays ? "from a wallet " : ""}(JavaScript agent)</h2>
  ${codeBlock(`import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.({ maxAmountPerPayment: "${spendCap}" }); // refuse any quote above this tool's price
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

${payExample(baseUrl, tool)}`, { name: "the paid call" })}
  <p class="tp-sub">${getWalletShortHtml()}</p>
${computePayable ? "" : `
  <h2 class="tp-h2">The quote (Python)</h2>
  ${codeBlock(pythonExample(baseUrl, tool), { name: "the Python quote" })}`}`}

  ${packsHtml}
  ${GUIDES_SLOT}

  ${RELATED_SLOT}
</div>${GUIDES_SLOT_END}
${ledgerFooterCompact({ credits: creditsPay })}
${creditsOnly ? "" : paidCallScript()}
${TOOL_RUN_SCRIPT()}${creditsRunScript(creditsRun)}${walletPayScript(walletPay)}`;
  // The guide links join the page only as far as its body budget allows: the
  // column's prose below the lead, less the Details paragraph, is counted as
  // built, and guides are added in order while the section still fits. Only what
  // is shown at first counts: words a control reveals later (the wallet button's
  // payment steps) cost a reader of the page nothing until they press it.
  const wordsOf = (html) => {
    const column = html.slice(0, html.indexOf(GUIDES_SLOT_END));
    const firstH2 = column.search(/<h2\b/);
    return firstH2 < 0 ? 0 : proseWordCount(shownAtFirst(column.slice(firstH2)).replace(/<p class="tp-sub tp-about">[\s\S]*?<\/p\s*>/i, " ").replace(GUIDES_SLOT, " ").replace(RELATED_SLOT, " ")
      .replace(/<(pre|table|figure|nav|script|style|button)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " "));
  };
  // The wallet's own form names its inputs in a heading: where that costs a page
  // its links, the heading and then the card line are said shorter.
  if (walletPay && !creditsRun) tighter.push([WALLET_PAY_ASK, WALLET_PAY_ASK_SHORT], [WALLET_PAY_CARD_LINE, WALLET_PAY_CARD_LINE_SHORT]);
  // The last of them: a tool many packs hold lists the first few.
  if (inPacks.length > PACKS_SHORT) tighter.push([packsHtml, packsList(inPacks.slice(0, PACKS_SHORT))]);
  let page = bodyNoGuides, bodyWords = wordsOf(page);
  // A page with no room for its first guide and its related tools says its longest sentences
  // shorter, one at a time, until the first few fit.
  const wanted = proseWordCount(guideSection(inGuides.slice(0, 1))) + proseWordCount(relatedSection(related.slice(0, TOOL_RELATED_MIN)));
  for (const [full, short] of tighter) {
    if (bodyWords + wanted <= TOOL_BODY_MAX_WORDS) break;
    if (!page.includes(full)) continue;
    page = page.replace(full, () => short);
    bodyWords = wordsOf(page);
  }
  // One guide comes first (the worked example a page has few of), then the
  // related tools, then the other guides, each link only while the body still
  // fits its budget, and the first guide only where a related tool fits beside it.
  // scripts/test-tool-page-links.js holds the totals over every page.
  const firstGuide = inGuides.slice(0, 1).filter((g) => bodyWords + proseWordCount(guideSection([g])) + proseWordCount(relatedSection(related.slice(0, 1))) <= TOOL_BODY_MAX_WORDS);
  const guideWords = proseWordCount(guideSection(firstGuide));
  const relatedFitting = [];
  for (const t of related) {
    if (bodyWords + guideWords + proseWordCount(relatedSection([...relatedFitting, t])) > TOOL_BODY_MAX_WORDS) break;
    relatedFitting.push(t);
  }
  const relatedWords = proseWordCount(relatedSection(relatedFitting));
  const fitting = [...firstGuide];
  for (const g of firstGuide.length ? inGuides.slice(1) : []) {
    if (bodyWords + relatedWords + proseWordCount(guideSection([...fitting, g])) > TOOL_BODY_MAX_WORDS) break;
    fitting.push(g);
  }
  const body = page.replace(GUIDES_SLOT, guideSection(fitting)).replace(RELATED_SLOT, relatedSection(relatedFitting)).replace(GUIDES_SLOT_END, "");

  return ledgerShell({
    title,
    credits: creditsPay,
    description: toolMetaDescription(tool, { computePayable, mpp, byCard }),
    canonical,
    baseUrl,
    activePath: "/tools",
    ogImage: `${baseUrl}/tools/${tool.slug}/card.png?v=${CARD_ART_VERSION}`,
    jsonLd,
    extraCss: TOOL_PAGE_CSS + PAID_CALL_CSS + TOOL_RUN_CSS + (creditsRun ? CREDITS_RUN_CSS : "") + (walletPay ? WALLET_PAY_CSS : ""),
    body,
    mpp,
    // The page's markdown copy (src/tool-markdown.js, src/markdown-negotiation.js).
    alternates: [{ type: "text/markdown", href: `${baseUrl}${toolMarkdownPath(tool.slug)}` }],
  });
}

// Price line for the new ledger card style: a run of tags (.ml-meta), so a
// narrow card wraps between "FREE w/ compute", the price and the route, never
// inside one of them.
function ledgerPriceLine(tool) {
  const p = ledgerEsc(priceWords(tool).short);
  const route = `<span style="white-space:normal;"><code style="background:transparent;color:var(--faint);font-size:var(--fs-xs);">${ledgerEsc(tool.method)} ${ledgerEsc(tool.path)}</code></span>`;
  const price = isComputePayable(tool)
    ? `<span><span style="background:var(--ok);color:var(--paper);font-weight:700;font-size:var(--fs-2xs);padding:var(--sp-0h) var(--sp-1);font-family:var(--font-mono);">FREE</span> w/ compute</span><span>or ${p}</span>`
    : `<span>${p}</span>`;
  return `<div class="ml-meta" style="margin:0;font-size:var(--fs-xs);color:var(--accent);">${price}${route}</div>`;
}

/** Category landing page — /tools/:category shows all tools in one category. */
/** A tool name in a card heading: a closing parenthetical (its tier or wire) is one unit, so a name too
 * long for its card breaks before the qualifier, never inside it, and names in one row wrap alike. */
function cardNameHtml(name, e) {
  const m = /^(.*\S)\s+(\([^()]+\))$/.exec(String(name));
  return m ? `${e(m[1])} <span class="ml-name-q">${e(m[2])}</span>` : e(name);
}

export function categoryPage(baseUrl, catalog, catKey) {
  const e = ledgerEsc;
  const cat = CATEGORIES[catKey];
  if (!cat) return null;
  const tools = toolList(catalog).filter((t) => t.category === catKey);
  if (!tools.length) return null;
  const freeCount = tools.filter(isComputePayable).length;
  const canonical = `${baseUrl}/tools/category/${catKey}`;
  // The shared payment sentence; card is named when a credits key pays
  // at least one of them (toolPage's creditsPay rule).
  const byCard = creditsSalesEnabled() && tools.some((t) => !t.identityBound && !paysThirdParty(t));
  const payHtml = payLineHtml({ cards: byCard, mpp: mppOffered(), attrs: 'style="color:var(--accent);"' });
  const nTools = `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;
  const title = `${cat.label} - ${nTools} | Agent402`;
  const description = firstFit([`${cat.blurb} ${nTools}, ${freeCount} free via proof-of-work.`, `${cat.label}: ${nTools} Agent402 tools priced per call, ${freeCount} free via proof-of-work.`]);
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: cat.label,
    description: cat.blurb,
    url: canonical,
    numberOfItems: tools.length,
    itemListElement: tools.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, url: `${baseUrl}/tools/${t.slug}` })),
  };
  const cards = tools.map((t) => {
    const desc = toolLine(t);
    return `<div class="ml-card">
  <h3 style="font-size:var(--fs-base);"><a href="/tools/${e(t.slug)}" class="ml-tap" style="text-decoration:none;color:var(--ink);">${cardNameHtml(t.name, e)}</a></h3>
  ${ledgerPriceLine(t)}
  <p>${e(desc)}</p>
  <div class="ml-card-foot">${isComputePayable(t)
    ? `<a href="/playground?slug=${e(t.slug)}" class="ml-tap" rel="nofollow" style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);text-decoration:none;font-weight:700;">try in playground →</a>`
    : `<a href="${e(NAV_PRIMARY_ACTION.href)}" class="ml-tap" style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);text-decoration:none;font-weight:700;">${e(NAV_PRIMARY_ACTION.label.toLowerCase())} →</a>`}</div>
</div>`;
  }).join("\n");

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Tools", "/tools"], [cat.label, `/tools/category/${catKey}`]]);

  const body = `<div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);">
  ${crumbs.nav}
  <h1 style="font-family:var(--font-body);font-weight:800;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin-bottom:var(--sp-2);">${e(cat.label)}</h1>
  <p style="color:var(--muted);font-size:var(--fs-lg);line-height:1.6;max-width:var(--measure);">${proseHtml(cat.blurb, e)}</p>
  <div style="background:var(--card);border:1px solid var(--hairline);padding:var(--sp-4) var(--sp-4h);margin:var(--sp-4h) 0;font-size:var(--fs-base);border-radius:var(--radius);"><b style="color:var(--accent);">${nTools}</b> in this category${freeCount ? `, <b style="color:var(--accent);">${freeCount} free</b> via proof-of-work` : ""}. <a href="/tools" class="ml-tap" style="color:var(--accent);">\u2190 All tools</a><p style="margin:var(--sp-2) 0 0;">${payHtml}</p></div>
  <div class="ml-grid ml-grid-2" style="margin:var(--sp-4h) 0;">${cards}</div>
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    activePath: "/tools",
    jsonLd: [jsonLd, crumbs.ld],
    body,
    // The category's markdown catalog (src/category-markdown.js).
    alternates: [{ type: "text/markdown", href: `${baseUrl}/tools/${catKey}.md` }],
  });
}

// On-site FAQ — surfaces the wiki FAQ for Google (FAQPage rich results) and for
// humans/agents landing on the site. The Q&A pairs are the single source for
// BOTH the visible HTML and the JSON-LD, so they can't drift apart. Answers may
// contain simple inline HTML (links) — allowed in FAQPage and rendered as-is.
// A function, not a constant: whether credits are on sale is read at render.
// Each answer is the fact plus a link to the page that holds the detail; the
// groups are the page's headings, in order.
export const FAQ_GROUPS = [
  ["paying", "Paying"],
  ["protocols", "x402 and MPP"],
  ["models", "Models and data"],
  ["sellers", "Sellers and the index"],
  ["service", "The service"],
];
// The newcomer's four questions, by the words a newcomer uses. Each reads the
// switch behind what it offers (card reports, credits, the credits connector),
// and the data answer states only what /privacy states
// (scripts/test-start-page.js holds its sentences to that page).
export const FAQ_FREE_Q = "Is it free?";
export const FAQ_CRYPTO_Q = "Do I need crypto?";
export const FAQ_PHONE_Q = "Does it work on my phone?";
export const FAQ_DATA_Q = "Is my data safe?";
// Read per render: the no-sale sentence is /privacy's own, scoped while the
// facilitator public index disclosure renders there.
export function faqDataSentences() {
  return ["Data you send to a tool is processed in memory and not stored", "Tools that read an outside source send it what the lookup needs", publicIndexNoSaleText()];
}
export function faqItems({ creditsOnSale = creditsSalesEnabled(), connector = creditsConnectorOn(), storefront = cardCheckoutOffered() } = {}) {
  const viaCredits = Boolean(creditsOnSale && connector);
  const data = faqDataSentences();
  const byCard = [storefront ? 'finished reports at <a href="/reports">/reports</a>' : "", creditsOnSale ? 'prepaid credits at <a href="/credits">/credits</a>' : ""].filter(Boolean).join(" and ");
  return [
  { g: "paying", q: FAQ_FREE_Q, a: `Most pure-CPU tools (text, math, encoding and others that ask no outside service) are: they accept proof-of-work, a sha256 puzzle solved by your own CPU (${powCostPhrase()}), and the hosted MCP connector runs that same set with no wallet and no signup. Free calls are limited to ${FREE_TIER_LIMITS_WORDS}, counted separately on the connector and over HTTP; a call past the limit answers 429 and says when to retry. Every other tool is priced per call, at the price listed in <a href="/pricing">/pricing</a>.` },
  { g: "paying", q: FAQ_CRYPTO_Q, a: creditsOnSale ? `No, a card pays for most tools: it buys ${byCard}, and the free tools run with no payment at all. The few tools a card does not pay for take a stablecoin from a wallet: ${RAILS_SHORT}. <a href="/start#fund">/start</a> shows how to fund a wallet.` : `Not to start. The free tools run with no wallet${byCard ? `, and a card buys ${byCard}` : ""}. An agent that pays per call from a wallet pays in a stablecoin: ${RAILS_SHORT}. <a href="/start#fund">/start</a> shows how to fund a wallet.` },
  { g: "paying", q: FAQ_PHONE_Q, a: `Yes. Add the Agent402 connector to Claude from your phone's browser and its tools run in the Claude app: the free tools with no wallet${viaCredits ? ", and most paid tools by card from a credits balance" : ""}. The steps are on <a href="/start#phone">/start</a>.${viaCredits ? "" : " Paid tools run from a computer with a wallet that pays per call."}` },
  { g: "paying", q: "Do I need an account or API key?", a: creditsOnSale
    // While credits are sold there IS a sign-in: a buyer signs in with an email
    // before paying, and the same email opens the balance (and connects an app).
    ? `Not to call a tool: payment - a prepaid credits key bought by ${creditsPayPhrase()} at <a href="/credits">/credits</a>, a stablecoin from a wallet, or proof-of-work - is the only credential, charged per call. Credits are the one sign-in: you sign in with your email to buy them${connector ? ", to open your balance and to connect an MCP app to it" : " and to open your balance"}.`
    : `No. Nothing here has a signup. Payment (USDC, proof-of-work, or a prepaid card-credits key you already hold) is the only credential, charged per call.` },
  { g: "paying", q: "Can I pay without a crypto wallet?", a: `Yes: buy a finished report at <a href="/reports">/reports</a> (${cardReportPriceRange(HUMAN_PRODUCTS)?.text || "priced per report"} by card, ${isHostedService() ? "refunded if it fails" : "the card refunded by the software if it fails"})${monitorSalesEnabled() ? ` or subscribe to a monitor at <a href="/monitors">/monitors</a> (${reportLadderProse({ monitorProducts: MONITOR_PRODUCTS }).monthly || "priced per month"} a month, cancel anytime)` : ""}.${creditsOnSale ? ' Prepaid credits at <a href="/credits">/credits</a> pay any paid tool except the wallet-scoped ones and the routes that buy from an outside seller, with <code>Authorization: Bearer a402_…</code>, debited only when a call succeeds; the unspent balance is refunded on request to the payment method that paid.' : " Prepaid credits are not on sale; a credits key bought earlier still pays any paid tool except the wallet-scoped ones and the routes that buy from an outside seller, with <code>Authorization: Bearer a402_…</code>, debited only when a call succeeds."}` },
  // DERIVED. Every figure in this answer was typed once and then outlived two
  // repricings: the pack ceiling was over ten times the real one and the card
  // range was quoted below its own floor, which a reader meets at checkout.
  { g: "paying", q: "What does it cost?", a: `Flat per-call prices from $0.001; most tools are ${TYPICAL_PRICE_RANGE.text}, premium AI and media tiers higher, skill packs ${PACK_PRICE_RANGE.text}, and report products ${agentReportPriceRange()?.text || "priced per product"} for an agent (${cardReportPriceRange(HUMAN_PRODUCTS)?.text || "priced per product"} by card, which includes payment processing). Every price is in <a href="/api/pricing">/api/pricing</a> and quoted in each 402; the metered model route quotes each request from its body.` },
  { g: "paying", q: "Which blockchain and asset does it use?", a: `${creditsOnSale ? "None for a card payment. From a wallet: " : ""}${RAILS_PAREN}. The buyer needs only the stablecoin: on EVM chains the service that settles the payment pays the network fee (gas).` },
  { g: "paying", q: "What happens if a tool fails after I pay?", a: `Over x402 an error is not charged: settlement runs only after a successful (under-400) response. ${SETTLE_FIRST_SENTENCE} A payment final before the call runs (a Tempo push transfer over MPP) is recorded when the call fails and repaid on chain; look one up with <code>GET /api/refunds/lookup?tx=&lt;hash&gt;</code>. Its <code>status</code> reads ${PUBLIC_REFUND_STATUSES.map((w) => `<code>${w}</code>`).join(", ")}, or <code>none</code> when no refund is recorded; <code>remitted</code> means the refund went unclaimed for three years and was paid to ${isHostedService() ? "North Carolina's" : "a state's"} unclaimed property program, where the owner can claim it. A few tools charge a partial result by design and say so in their description.` },
  { g: "protocols", q: "What is x402?", a: 'An open HTTP payment standard built on the 402 Payment Required status code, for machine-to-machine pay-per-call payments in stablecoins, with settlement infrastructure from Coinbase. How a paid request works here: <a href="/what-is-x402">x402 and MPP on Agent402</a>.' },
  { g: "protocols", q: "What is MPP, and does Agent402 support it?", a: 'Yes. MPP (Machine Payments Protocol) carries the same pay-per-call handshake in HTTP&rsquo;s standard auth headers. Paid endpoints accept its evm method, and most also accept its tempo method (memory and the long-running report routes take evm only), at the same URL and price. <a href="/api/pricing">/api/pricing</a> marks the exceptions: a route listed with <code>x402Schemes: ["upto"]</code> is paid with the x402 upto scheme (you sign a maximum and pay for what the call used plus the fixed part the quote names) or prepaid credits, and one listed with <code>paymentMethods: ["credits"]</code> is paid from a credits key only. Header by header: <a href="/what-is-x402#compare">the comparison table</a>; how a payment works here: <a href="/what-is-mpp">MPP on Agent402</a>.' },
  { g: "models", q: "Does using this spend my AI tokens?", a: "No. You never hand us a model key; a model we run is billed to us and priced into the call. Most of the catalog is deterministic code (parsers, hashes, math, a real browser). The model-backed ones are named: the /v1 gateway tiers, the report products, Decide (<code>/api/decide</code>), the router's judgment model, and the image, speech, transcription, embedding and AI-answer tools." },
  { g: "models", q: "Is there an OpenAI-compatible endpoint?", a: 'Yes. Point any OpenAI SDK at <code>base_url https://agent402.tools/v1/metered</code> (with <code>/v1/metered/messages</code> and <code>/v1/metered/responses</code> twins), ' + (creditsOnSale ? 'paid per call by card, with a prepaid <a href="/credits">credits key</a> as the SDK\'s API key, or in USDC from a wallet over x402 or MPP with no key' : 'paid per call in USDC over x402 or MPP with no API key') + '. How each request is quoted: <a href="/guides/x402-in-5-minutes">the five-minute guide</a>; flat tiers, embeddings and images: <a href="/pricing">/pricing</a>.' },
  { g: "models", q: FAQ_DATA_Q, a: `${data[0]}, except in the cases <a href="/privacy">/privacy</a> lists: the memory tools store data by design (wallet-keyed, owner-deletable, optional TTL), and there are short-lived response caches and decisions bought on /api/decide (30 days). ${data[1]}, and a model-backed tool forwards your input to the AI model provider that answers it; <a href="/privacy#third-parties">Third parties</a> names them. ${data[2]}` },
  { g: "sellers", q: "Can I find tools on other x402 sellers from here?", a: `Yes. <code>POST /api/route</code> ranks tools across every x402 seller we have crawled, found in public discovery registries re-read ${discoveryIntervalLabel()} and re-probed ${crawlIntervalLabel()}; a seller whose latest crawl failed is skipped until a crawl succeeds (its last five crawls set its health score), and a new one starts routable. Browse <a href="/marketplace">/marketplace</a> or page through <a href="/api/index">/api/index</a> (<code>?seller=&lt;host&gt;</code> for one origin), both free.` },
  { g: "sellers", q: "How do I list my own API?", a: 'For free: your origin is auto-discovered from public x402 discovery registries once it is live, or paste it on <a href="/sell">/sell</a> (or call <code>POST /api/index/register</code>) for an immediate probe. Settlement lands straight in your wallet, with 0% take.' },
  { g: "sellers", q: "How do I see which x402 sellers are most used?", a: `<code>GET <a href="/api/leaderboard">/api/leaderboard</a></code> returns the head of the on-chain ranking of x402 sellers by Base USDC settled volume: 25 rows by default, up to 50 with <code>?top=N</code>, and <code>totalSellers</code> for the full count. It refreshes ${leaderboardCadence()}, leaves Agent402 out unless you add <code>?include=all</code>, and <a href="/leaderboard">/leaderboard</a> shows how it is built.` },
  { g: "sellers", q: "How does the Smart Order Router decide which seller to route to?", a: `${routerChoiceSentence()} If the model declines every candidate, route-and-execute refuses before anything is paid. ${routingProofSentence()} More: <a href="/guides/smart-order-router">the router guide</a>.` },
  ...(isHostedService() ? [] : [{ g: "service", q: "Who runs this server?", a: `${ledgerEsc(operatorIdentity().sentence)} It runs the open source Agent402 software and is not the hosted service at agent402.tools. ${operatorIdentity().contactEmail ? `Contact: <a href="mailto:${ledgerEsc(operatorIdentity().contactEmail)}">${ledgerEsc(operatorIdentity().contactEmail)}</a>.` : `See <a href="/company">who runs this server</a>.`} Its receiving wallets are listed in <a href="/.well-known/x402">/.well-known/x402</a>.` }]),
  // The two entries below state the hosted service's own test pipeline,
  // wallet name and company, so only the hosted service shows them.
  ...(!isHostedService() ? [] : [
  { g: "service", q: "How do I know the service is honest?", a: 'The server is open source; CI re-tests every tool that runs without a third-party key against its own documented example before each deploy. The tools that know you by the wallet that pays (memory and usage) ' + (kalshiToolsEnabled() ? 'and one prediction-market family whose upstream throttles CI runners ' : '') + 'get a looser check, and one rate-limited data family runs on a rotation, covered across runs. Revenue settles on chain to the receiving wallets listed in <a href="/.well-known/x402">/.well-known/x402</a> (agent402.base.eth on Base and the other EVM chains).' },
  { g: "service", q: "Is Agent402 self-hostable and open source?", a: 'Yes: the server is open source under the AGPL-3.0 license (the client SDK, MCP connector, and tollbooth are MIT). Clone the repo and run it yourself for free, with or without payments enabled. It also ships agent402-tollbooth, an open-source pay-per-crawl gate for charging AI crawlers on your own site.' },
  { g: "service", q: "Who runs Agent402?", a: `Havok Holdings LLC: a public maintainer you can reach at <a href="mailto:help@agent402.tools">help@agent402.tools</a>, on <a href="${REPO_URL}">GitHub</a>, and on <a href="https://x.com/Agent402Tools">X</a>.` },
  ]),
  ];
}

export function faqPage(baseUrl) {
  const e = ledgerEsc;
  const canonical = `${baseUrl}/faq`;
  const title = "Agent402 FAQ: paying for AI agent tools over x402 and MPP";
  const description =
    "Answers for builders: how AI agents find, pay for and verify pay-per-call tools over x402 and MPP, the free proof-of-work tier, MCP and self-hosting.";
  const FAQ_ITEMS = faqItems();
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: FAQ_ITEMS.map((it) => ({
      "@type": "Question",
      name: it.q,
      acceptedAnswer: { "@type": "Answer", text: it.a },
    })),
  };

  const FAQ_CSS = `
  .fq-item { border-bottom:1px solid var(--hairline); }
  .fq-group { max-width:var(--measure); margin:0 0 var(--sp-7); }
  .fq-group h2 { padding-bottom:var(--sp-1); border-bottom:1px solid var(--hairline); }
  .fq-item > summary { list-style:none; cursor:pointer; display:flex; align-items:center; justify-content:space-between; gap:var(--sp-4); padding:var(--sp-4h) 0; font-family:var(--font-body); font-weight:800; font-size:var(--fs-lg); line-height:1.3; color:var(--ink); }
  .fq-item > summary::-webkit-details-marker { display:none; }
  .fq-mark { font-family:var(--font-mono); font-weight:400; font-size:var(--fs-xl); line-height:1; color:var(--accent); flex:none; transition:transform var(--dur-fast) ease; display:inline-block; }
  .fq-item[open] .fq-mark { transform:rotate(45deg); }
  @media (prefers-reduced-motion:reduce){ .fq-mark { transition:none; } }
  .fq-item p { color:var(--muted); font-size:var(--fs-base); line-height:1.7; margin:0; padding:0 0 var(--sp-5); max-width:var(--measure); }
  .fq-item a { color:var(--accent); }
  .fq-item code { background:var(--panel); color:var(--on-panel); font-family:var(--font-mono); padding:var(--sp-0h) var(--sp-1); font-size:var(--fs-sm); }
  .fq-item code a { color:var(--accent-lit); }
  `;

  const item = (it, open) => `<details class="fq-item"${open ? " open" : ""}><summary><span>${e(it.q)}</span><span class="fq-mark">+</span></summary><p>${proseCodeHtml(it.a)}</p></details>`;
  const groups = FAQ_GROUPS.map(([id, label], gi) => {
    const rows = FAQ_ITEMS.filter((it) => it.g === id);
    if (!rows.length) return "";
    return `<section id="${id}" class="fq-group">
  <h2 style="font-weight:700;font-size:var(--fs-2xl);line-height:1.1;letter-spacing:-.02em;margin:0 0 var(--sp-1);color:var(--ink);">${e(label)}</h2>
  ${rows.map((it, i) => item(it, gi === 0 && i === 0)).join("\n")}
  </section>`;
  }).join("\n");

  const body = `<div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);">
  <section>
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-2);">FAQ</div>
  <h1 class="ml-h1-display">Frequently asked questions</h1>
  <p style="color:var(--muted);font-size:var(--fs-lg);line-height:1.6;max-width:var(--measure);margin-bottom:var(--sp-6);">Agent402 is the open-source payment and trust layer for x402 and MPP, with 500+ ready tools an AI agent pays for per call.</p>
  </section>
  ${groups}
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    activePath: "/faq",
    jsonLd,
    extraCss: FAQ_CSS,
    body,
  });
}

// Scalar types a GET query parameter is published with as declared. Everything
// else (object, array) is documented as a string, because that is what a query
// string carries. Only "number" passed through before, so an input schema
// declaring "integer" or "boolean" was published as a string beside a numeric
// or boolean `example` - an example that does not validate against the type the
// same operation declares, on the surface a code generator reads.
const QUERY_PARAM_TYPES = new Set(["number", "integer", "boolean"]);
// The 429 every catalog operation can answer: the unpaid-request limits, and
// the in-flight coverage check on paid calls (src/inflight-cover.js).
// The region refusal (src/sanctioned-regions.js), on every paid operation
// while the block is on: answered before any payment is verified or settled.
const OPENAPI_451 = Object.freeze({ description: "Unavailable in the caller's region (reason unavailable_in_region), or a paid request whose region could not be read (reason location_unreadable), before any payment is verified or settled: charged false on x402; a Tempo push transfer is not claimed." });
// Said once, in info.x-guidance; each operation's 429 points here (the same
// words on every operation were 0.2 MB of the document).
const PAID_LIMITS_GUIDANCE = (baseUrl) => `Rate limits: a paid call to an HTTP route meets no general request rate limit, nor does a paid tool call on the hosted MCP connector. The free tier and unpaid price checks are rate limited, and ${baseUrl}${BUYING_AT_VOLUME_PATH} lists, with its figures, what can refuse a paid call with 429 (refused or failed payments, calls in flight a wallet's balance does not cover, a tool's own cap).`;
const OPENAPI_429 = Object.freeze({ description: "Refused before the tool runs: one of the documented limits (info.x-guidance says which a paid call meets), such as a rate limit or a wallet whose balance does not cover its paid calls in flight. Not charged on x402; a Tempo transfer sent before the call is recorded as owed and repaid after on-chain proof. Retry after Retry-After when present." });

// Inlined, not a $ref: naive dereferencers that crawl this document resolve
// every pointer from the root (see the components note below).
const ASYNC_JOB_SCHEMA = {
  type: "object",
  properties: {
    jobId: { type: "string" },
    status: { type: "string", enum: ["working", "completed", "failed"], description: "The original job status: working until the answer is ready, then completed or failed." },
    state: { type: "string", enum: ["queued", "running", "succeeded", "failed"], description: "The lifecycle: queued until the paid handler starts (payment verified), running while it works, then succeeded or failed." },
    stage: { type: "string", description: "What the run is doing: queued, started, a route-specific stage (video: submitted, generating, downloading; reports: their named steps), running, done or failed." },
    progress: { type: ["number", "null"], minimum: 0, maximum: 1, description: "Fraction done, when known." },
    progressEstimated: { type: "boolean", description: "true when progress is elapsed time against the route's typical run rather than reported by the run itself." },
    steps: { type: "object", properties: { done: { type: "integer" }, total: { type: "integer" } }, description: "Steps done out of the total, on routes that report steps." },
    etaSeconds: { type: ["integer", "null"], description: "Estimated seconds until the answer, when known." },
    elapsedSeconds: { type: "integer" }, expectedSeconds: { type: "integer", description: "The route's typical run, measured." }, maxSeconds: { type: "integer", description: "The route's run budget." },
    statusUrl: { type: "string" }, message: { type: "string" }, pollIntervalSeconds: { type: "integer", description: "Seconds to wait before the next poll (also sent as Retry-After)." },
    createdAt: { type: "string" }, updatedAt: { type: "string" }, expiresAt: { type: "string" },
    result: { type: "object", description: "On completed (state succeeded): { httpStatus, headers (payment receipt), body }." },
    error: { type: "object", description: "On failed: { httpStatus, body or message }. A run that failed with 502 or 504 reads httpStatus 503 with originalStatus (502 or 504), as the same call answered synchronously does." },
  },
};
// A well-formed Base payment hash: a generator or sweep that sends the
// published example gets the real answer shape (status none for a payment
// with no refund recorded), never a 400.
const REFUND_LOOKUP_EXAMPLE_TX = "0x3f9c2a7d41b8e06c5d2f7a9b13e48c60d7a2f95b1c3e8d40a6f2b97c5d1e3a08";
const REFUND_LOOKUP_SCHEMA = {
  type: "object",
  required: ["tx", "found", "status"],
  properties: {
    tx: { type: "string" },
    found: { type: "boolean", description: "True exactly when status is not none." },
    status: { type: "string", enum: ["owed", "sending", "held", "remitted", "paid", "void", "none"] },
    priceUsd: { type: ["number", "null"], description: "Price of the call this payment bought; the amount a refund repays." },
    amountUsd: { type: ["number", "null"], description: "Same as priceUsd." },
    network: { type: ["string", "null"], description: "CAIP-2 network the payment settled on." },
    chain: { type: ["string", "null"] },
    txUrl: { type: ["string", "null"], description: "The payment on its explorer." },
    refundTx: { type: ["string", "null"], description: "Our refund transaction, once paid." },
    refundTxUrl: { type: ["string", "null"] },
    refundedAt: { type: ["string", "null"], format: "date-time" },
    note: { type: "string" },
    refunds: {
      type: "array",
      description: "Every refund recorded for this transaction, oldest first: one, except where several payments settled in the same transaction. The fields above describe the one furthest from repaid.",
      items: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["owed", "sending", "held", "remitted", "paid", "void"] },
          priceUsd: { type: "number" },
          amountUsd: { type: "number" },
          refundTx: { type: ["string", "null"] },
          refundTxUrl: { type: ["string", "null"] },
          refundedAt: { type: ["string", "null"], format: "date-time" },
        },
      },
    },
  },
};

// The answers of GET /api/skill-packs.json and /api/skill-packs/{slug}/prompt
// (server.js), as their handlers build them.
const SKILL_PACK_LIST_SCHEMA = Object.freeze({
  type: "object",
  required: ["packs"],
  properties: {
    packs: {
      type: "array",
      items: {
        type: "object",
        required: ["slug", "title", "toolSlugs"],
        properties: {
          slug: { type: "string" },
          title: { type: "string" },
          tagline: { type: "string" },
          useCase: { type: "string" },
          toolSlugs: { type: "array", items: { type: "string" } },
          workflow: { type: "array", items: { type: "string" } },
          claudePrompt: { type: "string" },
          promptArgs: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" }, description: { type: "string" }, required: { type: "boolean" } } } },
          // The pack's one-call route, read from its catalog entry.
          catalogSlug: { type: "string" },
          method: { type: "string" },
          route: { type: "string" },
          url: { type: "string" },
          price: { type: "string" },
          priceUnit: { type: "string" },
          proofOfWork: { type: "boolean" },
          inputSchema: { type: "object" },
          inputExample: { type: "object" },
          schema: { type: "string" },
          fixture: { type: "string" },
        },
      },
    },
  },
});
const SKILL_PACK_PROMPT_SCHEMA = Object.freeze({
  type: "object",
  required: ["messages"],
  properties: {
    description: { type: "string" },
    messages: {
      type: "array",
      items: {
        type: "object",
        required: ["role", "content"],
        properties: {
          role: { type: "string", enum: ["user", "assistant"] },
          content: { type: "object", required: ["type", "text"], properties: { type: { type: "string", const: "text" }, text: { type: "string" } } },
        },
      },
    },
  },
});

// `originCatalog`: the catalog the origin-level sentences are read from (the
// first call and its price). A subset document passes the whole catalog, so
// its description quotes the same route and price as the full document.
/** The answer of the seller's free checks (/api/index/validate and /check). */
const sellerCheckAnswer = (more = {}) => ({ type: "object", required: ["ok", "fetched", "listed", "checks"], properties: {
  ok: { type: "boolean" }, fetched: { type: "boolean" }, listed: { type: "boolean" }, documentsWouldList: { type: "boolean" },
  buyersCanPay: { type: ["boolean", "null"], description: "true: a stock x402 buyer can pay what was read. false: a warning with stops true names what it cannot pay past. null: it rests on something only the route's own 402 shows, which buyersCanPayNote names." },
  buyersCanPayNote: { type: "string" },
  warnings: { type: "array", items: { type: "object", properties: { document: { type: "string" }, route: { type: "string" }, option: { type: "integer", description: "Which payment option of that route, from 1, when it has several." }, field: { type: "string" }, message: { type: "string" }, stops: { type: "boolean" }, confirm: { type: "boolean", description: "Fix it, or confirm that the route's own 402 has it." } } } },
  checks: { type: "object" }, error: { type: "string" }, notChecked: { type: "array", items: { type: "string" } }, ...more,
} });
export function openapiSpec(...args) { return stepsDone(openapiSpecSteps(...args)); }
/** The same document built a tool at a time: a generator that pauses after each,
 *  so a build ahead of its first reader gives the event loop back (src/build-steps.js). */
export function* openapiSpecSteps(baseUrl, catalog, { jsonBodyLimitOf = null, ownershipProofs = [], originCatalog = catalog, rows = null } = {}) {
  const geoBlockOn = sanctionsGeoBlockEnabled();
  const paths = {};
  // MPP start-here set (src/mpp-flagship.js), already filtered to routes the
  // 402 offers tempo on. Marked per operation and indexed at the top level.
  const mppFlagship = mppFlagshipRows(catalog);
  const mppFlagshipBySlug = new Map(mppFlagship.map((r) => [r.slug, r]));
  // Which clients get the x402 offer alone (src/mpp-offer-gate.js), read once.
  const offerGateClause = mppOfferGateClauseIfOffered({ code: (x) => x });
  const offerGateSentence = mppOfferGateSentenceIfOffered({ code: (x) => x });
  for (const tool of toolList(catalog)) {
    yield;
    const { method, path, discovery } = tool;
    // Every MPP offer the live 402 makes on this route, in the order it lists
    // them (tempo per currency, evm per chain, stripe) - read from the same
    // predicates and env the 402 middlewares read, so the document never
    // promises a method the 402 withholds (identity-bound and long-running
    // routes get no tempo; evm only on MPP_CHALLENGE_NETWORKS rails that are
    // also accepted; stripe only at or above the card minimum; nothing when a
    // method is switched off). The prose clause and x-payment-info both read it.
    const toolPriceUsd = Number(String(tool.price ?? "").replace(/[^0-9.]/g, "")) || 0;
    // `metered` is the rail's own test (server.js lightningPriceFor: a route
    // quoted from its body); a flat route priced by model has a quoteRange
    // and is not metered, and its 402 offers Lightning at the request's price.
    // Paid from a prepaid credits key only: no wallet payment is offered on it.
    const creditsOnly = tool.creditsOnly === true;
    const mppOffers = creditsOnly ? [] : mppOffersFor({ priceUsd: toolPriceUsd, identityBound: tool.identityBound, longRunning: tool.longRunning, slug: tool.slug, paysThirdParty: paysThirdParty(tool), metered: typeof tool.quote === "function", def: tool });
    const mppRails = mppRailsPhrase(mppOffers);
    const op = {
      operationId: `${tool.slug}${method === "GET" ? "Get" : ""}`,
      summary: `${tool.name} (${tool.quoteRange ? `from ${fromPriceLabel(tool)}` : tool.price}/call ${creditsOnly ? "from a prepaid credits key" : `via x402${mppRails ? " or MPP" : ""}`})`,
      // A route that can quote MORE than its list price for some bodies says so
      // here, in the same breath as the number. `x-price` stays the list price
      // (it is what this route charges for the models it serves, and every
      // other surface agrees with it); the sentence is what keeps the number
      // from reading as a ceiling it is not.
      // The 402 walkthrough lives ONCE in info.x-guidance; repeating it on
      // every operation was ~20% of a 2 MB document for no new information.
      description: `${tool.description}\n\nPrice: ${typeof tool.quote === "function" ? `quoted per request from the body, from ${fromPriceLabel(tool)}${tool.quoteFormula ? ` (${tool.quoteFormula})` : ""}` : `${tool.price} per call`}, ${creditsOnly ? `from a prepaid credits key only (Authorization: Bearer a402_<key>; ${baseUrl}/credits)` : `over x402 (${railsOrFor(tool)})${mppRails ? ` or MPP (${mppRails})` : ""}`}.${typeof tool.quote === "function" && String(tool.slug).startsWith("v1-chat-metered") ? ` ${meteredQuoteSentence()}` : ""}${typeof tool.tierQuote === "function" ? ` ${PRICED_BY_MODEL_NOTE}` : ""}${meteredTwinPath(tool.slug) ? ` For the same models quoted per request from the body (on x402, Tempo and credits, settlement never exceeds the quote), use POST ${meteredTwinPath(tool.slug)}.` : ""} Docs: ${baseUrl}/tools/${tool.slug}`,
      tags: [tool.category],
      responses: {
        200: {
          // A captured example (src/tool-output-examples.js) says where it came
          // from: a real paid answer and its date, and model-generated when so.
          description: discovery?.output?.captured && !binaryTypesOf(tool) ? `Success. ${captureNote(discovery.output.captured)}` : "Success",
          // A replayed answer says so (src/idempotency.js).
          headers: { "X-Idempotent-Replay": { $ref: "#/components/headers/IdempotentReplay" }, "X-Replayed-Answer": { $ref: "#/components/headers/ReplayedAnswer" }, ...(creditsOnly ? {} : { [KEPT_ANSWER_HEADER]: { $ref: "#/components/headers/KeptAnswer" } }) },
          // A binary tool answers raw bytes (one content type per format it
          // can produce), never the JSON note its discovery example carries.
          // The listing's type (the one the published example answers with)
          // comes first; a tool that can also answer JSON (dub's json mode)
          // lists it with its schema.
          content: Object.fromEntries(responseTypesOf(tool).map((t) => [t, t === JSON_MIME
            ? { schema: responseSchemaFor(path, discovery?.output?.example, discovery?.output?.optional), example: discovery?.output?.example ?? {}, ...(discovery?.output?.captured ? { "x-example-source": { kind: "captured-paid-answer", capturedAt: discovery.output.captured.capturedAt, modelBacked: discovery.output.captured.modelBacked === true } } : {}) }
            : { schema: { type: "string", format: "binary" } }])),
        },
        402: creditsOnly ? { description: "Payment Required - this operation is paid from a prepaid credits key only: the JSON body says so, and offers no x402 or MPP payment." } : { description: `Payment Required - x402 payment requirements in the PAYMENT-REQUIRED header, mirrored in the JSON body, and MPP challenges (WWW-Authenticate: Payment)${offerGateClause ? `; ${offerGateClause}` : ""}. A first-contact body also carries payment: this request's price in dollars on the named network, how to pay, the proof-of-work path on a free-tier tool (noWallet), the caller's own inputs on a route quoted from its body (quote), and links to /llms.txt, the pay section of /agents.md and the MCP connector. ${PAYMENT_RETRY_VERBS_NOTE}` },
        400: { description: "Invalid input - the JSON body names the tool's input schema (expected, required), its example, and howToCall: the same example as a ready-to-run request (method, url, and a JSON body, or form parts for a multipart tool), with the other method under alternate where it is served; a call over 1024 bytes carries only method and url" },
        // One shared object (the description is the same on every route).
        429: OPENAPI_429,
        ...(geoBlockOn ? { 451: OPENAPI_451 } : {}),
      },
      "x-price": tool.price,
      ...(mppFlagshipBySlug.has(tool.slug) ? { "x-mpp-flagship": { order: mppFlagshipBySlug.get(tool.slug).order, why: mppFlagshipBySlug.get(tool.slug).why } } : {}),
      ...(creditsOnly ? { security: [{ creditsKey: [] }], "x-agent402-payment-methods": ["credits"] } : { "x-payment-protocol": "x402",
      // ONE x-payment-info object serves two advisory readers, each keyed on
      // its own fields (extra keys are tolerated by both):
      //   - x402scan (docs/DISCOVERY.md in Merit-Systems/x402scan) reads
      //     `protocols` + `price` (decimal-dollar amount);
      //   - MPP discovery (paymentauth.org draft-payment-discovery; MPPScan
      //     crawls this) reads the multi-offer `offers` array — amount in
      //     SMALLEST currency units, currency = token contract address. The
      //     runtime 402 stays authoritative; the shim (src/mpp-shim.js) is
      //     what actually answers MPP's evm/charge wire, and src/mpp-tempo.js
      //     the tempo one.
      "x-payment-info": (() => {
        const priceUsd = toolPriceUsd;
        // Per-request-priced routes (metered, priced by model) publish their
        // range, never the catalog floor as if it were the price.
        const range = tool.quoteRange || null;
        const fmtUsd = (n) => String(Number(n.toFixed(6)));
        // A chain's settlement premium, added to the amounts below when the
        // buyer settles there (the same map the 402 prices through).
        const premium = premiumUsdByNetworkName();
        // The route's MPP offers, computed once above from the 402's own predicates.
        const mpp = mppOffers;
        const firstOf = (m) => mpp.find((o) => o.method === m && o.intent === "charge");
        return {
          // STRUCTURED protocol objects, not bare strings: @agentcash/discovery
          // (MPPScan's crawler, whose L3 output x402scan consumes) parses
          // structured x-payment-info with zod — an object `price` next to
          // string protocols fails the structured schema AND the legacy
          // fallback, losing both price and protocols. Each mpp entry
          // requires non-empty method/intent/currency. One entry per METHOD
          // (its preferred currency); `offers` below carries every currency.
          protocols: [
            { x402: {} },
            ...["tempo", "evm", "stripe", "lightning"].filter(firstOf).map((m) => ({ mpp: { method: m, intent: "charge", currency: firstOf(m).currency } })),
            // The session intent (src/mpp-sessions.js), where this route takes it.
            ...(() => { const s = mpp.find((o) => o.intent === "session"); return s ? [{ mpp: { method: s.method, intent: "session", currency: s.currency } }] : []; })(),
          ],
          price: range
            ? { mode: "dynamic", currency: "USD", min: fmtUsd(tool.leastQuoteUsd ?? range.minUsd), max: fmtUsd(range.maxUsd) }
            : { mode: "fixed", currency: "USD", amount: String(tool.price ?? "").replace(/[^0-9.]/g, "") || "0" },
          // How a dynamic price is computed from the body, where the route states it.
          ...(range && tool.quoteFormula ? { quoteFormula: tool.quoteFormula } : {}),
          ...(Object.keys(premium).length ? { premiumUsdByNetwork: premium } : {}),
          // An offer priced at a rate (Lightning: sats at the BTC/USD rate
          // when the 402 is issued) has no fixed amount in its currency: it
          // states amount null and the dollar price in amountUsd, never the
          // dollar price converted at the currency's decimals (which read a
          // $0.01 route as 0 sats).
          offers: mpp.map((o) => ({
            intent: o.intent,
            method: o.method,
            amount: range || o.atRate ? null : baseUnitsOrNull(priceUsd, o.decimals),
            ...(o.atRate && !range ? { amountUsd: fmtUsd(priceUsd) } : {}),
            currency: o.currency,
            ...(o.chainId ? { chainId: o.chainId } : {}),
            description: o.description,
          })),
          // The Circle Gateway batched option, where the live offer carries
          // it (src/gateway-nanopayments.js): the same price on a second
          // exact accept the buyer pays from a Gateway balance, no gas per payment.
          // Identity-bound routes and routes with a lasting effect
          // (defHasLastingEffect) keep the plain accept only. Absent while
          // the option is off.
          ...(() => {
            const gw = gatewayOfferPublic();
            if (!gw || tool.identityBound || defHasLastingEffect(tool)) return {};
            return { nanopayments: { kind: gw.kind, networks: Object.keys(gw.networks), buyerGas: "none per payment. After a USDC deposit into Gateway (an on-chain transfer the buyer makes and pays gas for), each payment is a signature against that balance, with no gas per payment.", settlement: "batched off chain by Circle Gateway", select: `the accept whose extra.name is ${gw.kind}` } };
          })(),
        };
      })() }),
    };
    const props = discovery?.inputSchema?.properties ?? {};
    const required = discovery?.inputSchema?.required ?? [];
    // Every route accepts Idempotency-Key; only PoW-eligible (non-wallet-only)
    // routes accept X-Pow-Solution as an alternative to x402 payment. Neither
    // was declared as a parameter before - a caller had to already know these
    // headers exist from prose docs, not from the machine-readable spec.
    const headerParams = [
      {
        name: "Idempotency-Key",
        in: "header",
        required: false,
        description: `The same key, route and body within 10 minutes replays the paid result without charging again ${KEYED_REPLAY_WHO}. ${KEYED_REPLAY_ELSE} A copy sent while the first is still running gets 409 with Retry-After and does not run.${binaryTypesOf(tool) ? " Send one with every paid call of this tool: it answers with a file, and a file is kept for a repeat only for a call that carried a key." : ""}`,
        schema: { type: "string" },
      },
      ...(tool.asyncProfile ? [{
        name: "Prefer",
        in: "header",
        required: false,
        description: `respond-async: a paid call gets 202 and a job link at once (Location, statusUrl) instead of waiting${tool.asyncProfile.maxSeconds ? ` up to ${tool.asyncProfile.maxSeconds} s` : " on the connection"}; or send wait=${tool.asyncProfile.maxSeconds} to hold the connection and get the answer in the same response (a plain call with no Prefer header is refused with 400 before payment); poll GET /api/jobs/{id} (free, honor Retry-After) until status is completed or failed (state succeeded or failed).${tool.asyncProfile.slow ? " Recommended on this route." : ""} Payment settles only when the answer is ready${JOB_PUSH_EXCEPTION}.${settleFirstClause(tool)}${needsAsyncOrWait(tool.asyncProfile) ? ` wait=${tool.asyncProfile.maxSeconds}: wait on this connection for the answer instead. A paid call with neither is answered 400 before any payment is taken.` : ""}`,
        schema: needsAsyncOrWait(tool.asyncProfile)
          ? { type: "string", examples: ["respond-async", `wait=${tool.asyncProfile.maxSeconds}`] }
          : { type: "string", enum: ["respond-async"] },
      }] : []),
      ...returningWalletHeaderParams(tool),
      ...upstreamKeyHeaderParams(tool),
      ...(isComputePayable(tool) ? [{
        name: "X-Pow-Solution",
        in: "header",
        required: false,
        description: `Free alternative to paying: <token>:<nonce> from GET /api/pow/challenge?slug=${tool.slug}.`,
        schema: { type: "string" },
      }] : []),
    ];
    if (method === "GET") {
      op.parameters = [
        ...Object.entries(urlCapProperties(props)).map(([name, schema]) => ({
          name,
          in: "query",
          required: required.includes(name),
          description: schema.description,
          // A string field's published length cap (maxLength, the number the
          // handler enforces) and its closed set of values (enum) ride on the
          // parameter as they do on a JSON body.
          schema: {
            type: QUERY_PARAM_TYPES.has(schema.type) ? schema.type : "string",
            ...(Number.isInteger(schema.maxLength) && (!QUERY_PARAM_TYPES.has(schema.type) || schema.type === "string") ? { maxLength: schema.maxLength } : {}),
            ...(schema.type === "string" && Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((v) => typeof v === "string") ? { enum: [...schema.enum] } : {}),
          },
          ...(discovery?.input?.[name] !== undefined ? { example: discovery.input[name] } : {}),
        })),
        ...headerParams,
      ];
    } else {
      // JSON for every route but the multipart ones (src/openapi-request.js).
      op.requestBody = openapiRequestBody(discovery);
      op.parameters = headerParams;
      // The largest JSON body this server's parser reads on the route, in
      // bytes: a client that reads a local file into a field (agent402-mcp)
      // refuses a call over it before it pays.
      const bodyLimit = op.requestBody?.content?.["application/json"] && typeof jsonBodyLimitOf === "function" ? jsonBodyLimitOf(path) : null;
      if (Number.isInteger(bodyLimit) && bodyLimit > 0) op["x-agent402-max-body-bytes"] = bodyLimit;
    }
    if (tool.asyncProfile && op.responses) op.responses["202"] = { description: "Accepted (Prefer: respond-async): status working, state queued; poll its statusUrl, waiting Retry-After seconds between polls. Nothing has settled yet.", content: { "application/json": { schema: ASYNC_JOB_SCHEMA } } };
    // Machine-readable duration and async advice (src/slow-routes.js): the
    // same block /api/pricing rows and a slow route's 402 body carry.
    if (tool.asyncProfile) op["x-agent402-async"] = asyncAdvice(tool);
    // The other names this server accepts for a required field
    // (src/input-aliases.js): a client that checks required fields before it
    // pays reads them, so it never refuses a call this server serves.
    const aliases = requiredFieldAliasesOf(tool);
    if (Object.keys(aliases).length) op["x-agent402-input-aliases"] = aliases;
    paths[path] = paths[path] ?? {};
    paths[path][method.toLowerCase()] = op;
    // What the compact document says once for many operations (src/openapi-compact.js).
    rows?.set(op, {
      slug: tool.slug, name: tool.name, from: tool.quoteRange ? `from ${fromPriceLabel(tool)}` : null, description: tool.description, mppOffers,
      networks: creditsOnly ? [] : x402RailsFor(tool).map((r) => ({ network: r.caip2, name: r.name, asset: r.asset })),
      prefer: tool.asyncProfile && needsAsyncOrWait(tool.asyncProfile) ? tool.asyncProfile.maxSeconds : 0,
    });
  }
  paths["/api/jobs/{id}"] = {
    get: {
      operationId: "getAsyncJob",
      security: [],
      summary: "Collect a job started with Prefer: respond-async",
      description: `Free. Returns the job's status (working, completed, failed, as since the feature shipped) and its state (queued, running, succeeded, failed) with its stage, progress (0 to 1 when known, labeled progressEstimated when it is elapsed time against the route's typical run) and etaSeconds; a state that is not final sets Retry-After. A succeeded job carries the route's answer in result.body with its payment receipt in result.headers, and a failed job says why in error (on x402 a failed run is not charged). ${SETTLE_FIRST_SENTENCE} The id is the link the 202 returned; it expires after one hour.`,
      tags: ["jobs"],
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", pattern: "^[0-9a-f]{48}$" } }],
      responses: {
        200: { description: "The job.", content: { "application/json": { schema: ASYNC_JOB_SCHEMA } } },
        404: { description: "Unknown job id." },
        410: { description: "The job link has expired." },
      },
    },
  };
  // The free refund lookup: one transaction per ask, every refund recorded for it.
  const refundLookupOp = (operationId) => ({
    operationId,
    security: [],
    summary: "Refund status of one transaction's payments, by the payment transaction",
    description: "Free. Answers whether a payment that was charged and not delivered is refunded: found, status (owed, sending, held for review, remitted (unclaimed for three years and paid to the state's unclaimed property program, where the owner claims it), paid, void, or none for a transaction with no refund recorded, which is also the answer for one never seen), priceUsd of the call it paid for, network, chain, the payment's and the refund's explorer links, refundTx once sent, and refunds (every refund recorded for that transaction). One transaction per ask; never a wallet's list, never a wallet address, the payer or the tool bought. Rate limited per client address (429 with Retry-After).",
    tags: ["refunds"],
    parameters: [{ name: "tx", in: "query", required: true, description: "The payment's transaction: 0x plus 64 hex on EVM chains, 64 hex on Stellar, a base58 signature on Solana, a 52-character id on Algorand.", schema: { type: "string", maxLength: 100 }, example: REFUND_LOOKUP_EXAMPLE_TX }],
    responses: {
      200: { description: "The refund status of that one transaction (one transaction per ask).", content: { "application/json": { schema: REFUND_LOOKUP_SCHEMA } } },
      400: { description: "tx is not one transaction hash." },
      429: { description: "Too many lookups from this address; retry after Retry-After seconds." },
    },
  });
  // The buyer's own signed statement of paid calls, and each route's fingerprint.
  paths["/api/spend-statement"] = {
    get: {
      operationId: "getSpendStatement",
      security: [],
      summary: "Your own paid calls over a window, signed with the receipt key",
      description: `Free. Names the buyer by a credits key (Bearer), a wallet session where wallet sign-in is on, or a one-time EVM wallet signature in ${STATEMENT_WALLET_HEADER} and ${STATEMENT_PROOF_HEADER}, and answers only that buyer's calls. The statement is signed with the receipt key and checkable offline against /.well-known/agent402-receipt-key.json; it answers 503 while no receipt key is loaded. A wallet statement can answer its rows as CSV (format=csv; the summary receipt rides in a header); a credits statement is JSON only. Rate limited per client address.`,
      parameters: [
        { name: "from", in: "query", required: false, schema: { type: "string", maxLength: 256 }, description: "ISO date or timestamp, inclusive." },
        { name: "to", in: "query", required: false, schema: { type: "string", maxLength: 256 }, description: "ISO date or timestamp, inclusive. Default now." },
        { name: "limit", in: "query", required: false, schema: { type: "string", pattern: "^[0-9]{1,6}$" }, description: "Rows per page (wallet statement)." },
        { name: "cursor", in: "query", required: false, schema: { type: "string", maxLength: 256 }, description: "The nextCursor of the previous page (wallet statement)." },
        { name: "format", in: "query", required: false, schema: { type: "string", enum: ["json", "csv"] }, description: "json (default) or csv (wallet statement only)." },
        { name: STATEMENT_WALLET_HEADER, in: "header", required: false, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" }, description: `The EVM wallet the statement is for, sent with ${STATEMENT_PROOF_HEADER} (a wallet statement).` },
        { name: STATEMENT_PROOF_HEADER, in: "header", required: false, schema: { type: "string", pattern: "^[0-9]{9,11}\\.0x[0-9a-fA-F]{130}$" }, description: `<unix seconds>.<signature>: the wallet's personal_sign signature over the statement message, sent with ${STATEMENT_WALLET_HEADER}.` },
      ],
      responses: {
        200: {
          description: "The statement: the report, its SHA-256 and a summary receipt signed over it; or, with format=csv, the rows as a CSV file.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["report", "reportSha256", "summaryReceipt", "verification"],
                properties: {
                  report: {
                    type: "object",
                    required: ["document", "version", "window", "currency", "totals", "byTool", "byDay", "rows"],
                    properties: {
                      document: { type: "string", const: "agent402-spend-statement" },
                      version: { type: "integer" },
                      issuer: { type: ["string", "null"] },
                      wallet: { type: "string", description: "The proven wallet (wallet statement)." },
                      account: { type: "object", description: "The credits key's id (credits statement).", properties: { kind: { type: "string" }, keyId: { type: "string" } } },
                      generatedAt: { type: "string", format: "date-time" },
                      window: { type: "object", properties: { from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" } } },
                      currency: { type: "string" },
                      totals: { type: "object", additionalProperties: true },
                      byTool: { type: "array", items: { type: "object" } },
                      byDay: { type: "array", items: { type: "object" } },
                      rows: { type: "array", items: { type: "object", properties: { at: { type: "string" }, slug: { type: ["string", "null"] }, route: { type: ["string", "null"] }, priceUsd: {} } } },
                      receipts: { type: "object" },
                      refunds: { type: "object" },
                    },
                  },
                  reportSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
                  summaryReceipt: { type: ["string", "null"], description: "A compact JWS over reportSha256, signed with the receipt key." },
                  verification: { type: "object", properties: { keys: { type: "string" }, verify: { type: "string" }, summary: { type: "string" } } },
                },
              },
            },
            "text/csv": { schema: { type: "string" } },
          },
        },
        400: { description: "A malformed window or proof." }, 401: { description: "No buyer named or proven." }, 429: { description: "Rate limited." }, 503: { description: "No receipt key loaded." },
      },
    },
  };
  paths["/api/tool-fingerprints"] = {
    get: {
      operationId: "getToolFingerprints",
      security: [],
      summary: "A fingerprint per route, so an agent can tell when a tool changed",
      description: "Free. A sha256 per route over its method, path, price rule, input schema, published output schema and description; ?slug= narrows to one tool. The document is signed with the receipt key while one is loaded.",
      parameters: [{ name: "slug", in: "query", required: false, schema: { type: "string", maxLength: 120 } }],
      responses: {
        200: {
          description: "The fingerprints.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["document", "version", "algorithm", "listFingerprint", "routes", "tools"],
                properties: {
                  document: { type: "string", const: "agent402-catalog-fingerprints" },
                  version: { type: "integer" },
                  url: { type: "string" },
                  algorithm: { type: "string", const: "sha256" },
                  canonicalization: { type: "string" },
                  covers: { type: "array", items: { type: "string" } },
                  use: { type: "string" },
                  connector: { type: "string" },
                  listFingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$", description: "sha256 over every route's method, path and fingerprint." },
                  routes: { type: "integer", description: "Routes in the catalog." },
                  slug: { type: "string" },
                  tools: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["method", "path", "fingerprint"],
                      properties: { slug: { type: ["string", "null"] }, method: { type: "string" }, path: { type: "string" }, fingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } },
                    },
                  },
                  signature: { type: "object", description: "Present while a receipt key is loaded.", properties: { jws: { type: "string" }, typ: { type: "string" }, keys: { type: "string" }, covers: { type: "string" } } },
                },
              },
            },
          },
        },
        404: { description: "No tool with that slug." },
      },
    },
  };
  // A streamed paid answer's signed receipt, kept where its head said.
  if (receiptsServed()) paths[`${RECEIPT_FETCH_PATH}/{key}`] = {
    get: {
      operationId: "getStreamedReceipt",
      security: [],
      summary: "The signed receipt of a streamed paid answer, by the token its head named",
      description: `Free. A paid answer written in parts names ${RECEIPT_URL_HEADER} in its head; once it finished 200, this answers the same ${RECEIPT_HEADER} receipt a trailer carries (a compact JWS, checked against /.well-known/agent402-receipt-key.json or at POST /api/receipts/verify with the bytes received), for ${RECEIPT_FETCH_DAYS} days. The key is the random token the head named, never the call's settlement, so only the buyer can fetch it. A failed, free or trial call and a referral copy are never signed, so they have none. Rate limited per client address (429 with Retry-After).`,
      tags: ["receipts"],
      parameters: [{ name: "key", in: "path", required: true, description: "The settlement or token the answer's head named.", schema: { type: "string", pattern: "^[A-Za-z0-9_.:-]{16,200}$" } }],
      responses: {
        200: { description: "The receipt.", content: { "application/json": { schema: { type: "object", properties: { receipt: { type: "string" }, header: { type: "string" }, keys: { type: "string" }, verify: { type: "string" }, ...(postQuantumPublished() ? { postQuantumSignature: { type: "string", description: "The receipt's second signature (ML-DSA-65), a compact JWS with a detached payload, when one was made; POST /api/receipts/verify checks it as postQuantumSignature." } } : {}) }, required: ["receipt"] } } } },
        400: { description: "key is not a settlement or token." },
        404: { description: "No receipt is kept under that key." },
        429: { description: "Too many reads from this address; retry after Retry-After seconds." },
      },
    },
  };
  paths["/api/catalog-changes"] = {
    get: {
      operationId: "getCatalogChanges",
      security: [],
      summary: "Dated catalog changes: tools and packs added, retired and repriced",
      description: "Free. Newest first. added: the day a route was first published; routes published by the first day of that record are counted in addedOnOrBefore, not listed. retired: the day and replacement each retired route's 410 names. repriced: changelog items under Pricing that name the tool, with today's list price. Re-run your fixtures for a tool when it appears here; /api/tool-fingerprints tells you whether its definition changed.",
      parameters: [
        { name: "since", in: "query", required: false, description: "Only changes on or after this day.", schema: { type: "string", format: "date" } },
        { name: "kind", in: "query", required: false, schema: { type: "string", enum: ["added", "retired", "repriced"] } },
        { name: "slug", in: "query", required: false, schema: { type: "string", maxLength: 120 } },
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000, default: 200 } },
      ],
      responses: {
        200: {
          description: "The changes.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["document", "changes", "returned", "matched", "complete", "truncated"],
                properties: {
                  document: { type: "string", const: "agent402-catalog-changes" },
                  addedOnOrBefore: { type: ["object", "null"], properties: { date: { type: "string", format: "date" }, liveTools: { type: "integer" } } },
                  undatedLiveTools: { type: "integer" },
                  liveTools: { type: "integer" },
                  returned: { type: "integer" }, matched: { type: "integer" }, complete: { type: "boolean" }, truncated: { type: "boolean" },
                  changes: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["date", "kind", "slug", "route", "source"],
                      properties: {
                        date: { type: "string", format: "date" },
                        kind: { type: "string", enum: ["added", "retired", "repriced"] },
                        slug: { type: "string" },
                        route: { type: "string" },
                        price: { type: ["string", "null"], description: "Today's list price (added and repriced rows)." },
                        replacement: { type: ["object", "null"], properties: { slug: { type: "string" }, route: { type: "string" } } },
                        note: { type: "string" },
                        text: { type: "string", description: "The changelog item (repriced rows)." },
                        source: { type: "string", enum: ["published-slugs", "retired-tools", "changelog"] },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        400: { description: "A malformed since, kind, slug or limit." },
      },
    },
  };
  paths["/api/refunds"] = { get: refundLookupOp("getRefundStatus") };
  paths["/api/refunds/lookup"] = { get: refundLookupOp("lookupRefund") };
  // Document the skill-pack discovery surface so SDK generators and agent
  // frameworks that consume the OpenAPI spec learn about the curated multi-tool
  // workflows. Free, no payment required — these are discovery/composition
  // helpers, not paywalled tools.
  paths["/api/skill-packs.json"] = {
    get: {
      operationId: "listSkillPacks",
      // Explicit no-auth marker: discovery crawlers flag operations with
      // neither x-payment-info nor a security declaration as "no auth mode".
      security: [],
      summary: "List curated multi-tool workflows (skill packs)",
      description:
        "Curated, ordered sequences of Agent402 tool calls for tasks no single tool covers (e.g. audit a domain, diagnose deliverability). Each pack includes the tool slugs to call in order, a Claude-ready prompt template, and declared prompt arguments. Same data exposed as MCP prompts on the hosted connector. Free.",
      tags: ["workflows"],
      responses: {
        200: {
          description: "All skill packs.",
          content: { "application/json": { schema: SKILL_PACK_LIST_SCHEMA } },
        },
      },
    },
  };
  paths["/api/skill-packs/{slug}/fixture"] = {
    get: {
      operationId: "getSkillPackFixture",
      security: [],
      summary: "A skill pack's published example input and answer shape",
      description: "Free. The input the pack's listing publishes and its answer envelope, with each step's result taken from that tool's own published example. Not a live run: check inputs and a parser before paying. The same data as a page at /skills/{slug}/fixture.",
      tags: ["workflows"],
      parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string", enum: SKILL_PACKS.map((p) => p.slug) }, example: SKILL_PACKS[0]?.slug }],
      responses: {
        200: { description: "The fixture.", content: { "application/json": { schema: { type: "object", required: ["pack", "route", "live", "exampleInput", "exampleAnswer", "steps"], properties: { pack: { type: "string" }, title: { type: "string" }, route: { type: "string" }, live: { type: "boolean", const: false }, exampleInput: { type: ["object", "null"] }, answerKeys: { type: "array", items: { type: "string" } }, exampleAnswer: { type: "object" }, steps: { type: "array", items: { type: "object", properties: { slug: { type: "string" }, route: { type: ["string", "null"] }, exampleResult: {} } } } } } } } },
        404: { description: "Unknown slug. Use /api/skill-packs.json to list." },
      },
    },
  };
  paths["/api/skill-packs/{slug}/schema"] = {
    get: {
      operationId: "getSkillPackSchema",
      security: [],
      summary: "A skill pack's input as a JSON Schema document",
      description: "Free. The input of the pack's one-call route as a JSON Schema (draft 2020-12) with its published example under examples, and under x-agent402 the method, route, price, whether proof-of-work pays it, and the answer's keys and example. Every value is read from the pack's catalog entry.",
      tags: ["workflows"],
      parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string", enum: SKILL_PACKS.map((p) => p.slug) }, example: SKILL_PACKS[0]?.slug }],
      responses: {
        200: { description: "The schema document.", content: { "application/schema+json": { schema: { type: "object", required: ["$schema", "$id", "type", "properties", "required", "examples", "x-agent402"], properties: { $schema: { type: "string" }, $id: { type: "string" }, title: { type: "string" }, description: { type: "string" }, type: { type: "string", const: "object" }, properties: { type: "object" }, required: { type: "array", items: { type: "string" } }, examples: { type: "array", items: { type: "object" } }, "x-agent402": { type: "object", required: ["pack", "catalogSlug", "method", "route", "url", "price", "proofOfWork"], properties: { pack: { type: "string" }, catalogSlug: { type: "string" }, method: { type: "string" }, route: { type: "string" }, url: { type: "string" }, price: { type: "string" }, priceUnit: { type: "string" }, proofOfWork: { type: "boolean" }, toolSlugs: { type: "array", items: { type: "string" } }, answerKeys: { type: "array", items: { type: "string" } }, answerExample: { type: "object" }, fixture: { type: "string" }, page: { type: "string" } } } } } } } },
        404: { description: "Unknown slug. Use /api/skill-packs.json to list." },
      },
    },
  };
  paths["/api/skill-packs/{slug}/prompt"] = {
    get: {
      operationId: "getSkillPackPrompt",
      security: [],
      summary: "Get a templated workflow prompt for a single skill pack",
      description:
        "Returns the rendered MCP-style messages for the named skill pack with the given arguments substituted in. Same output as MCP prompts/get on the hosted connector - usable directly with any LLM. Per-pack argument names come from /api/skill-packs.json. Free.",
      tags: ["workflows"],
      parameters: [
        {
          name: "slug",
          in: "path",
          required: true,
          description: `Skill pack slug. Known values: ${SKILL_PACKS.map((p) => p.slug).join(", ")}.`,
          schema: { type: "string", enum: SKILL_PACKS.map((p) => p.slug) },
          example: SKILL_PACKS[0]?.slug ?? "security-audit",
        },
      ],
      responses: {
        200: {
          description: "Rendered prompt messages.",
          content: { "application/json": { schema: SKILL_PACK_PROMPT_SCHEMA } },
        },
        404: { description: "Unknown slug. Use /api/skill-packs.json to list." },
      },
    },
  };
  paths["/api/scorecard"] = {
    get: {
      operationId: "getBuyerScorecard",
      security: [],
      summary: "Buyer scorecard: outside paying wallets per UTC month",
      description: "Free. Per UTC calendar month (the current month to date and the six before it), from the sales ledger: distinct outside paying wallets, wallets that also paid in an earlier month, wallets with paid calls on 2 or more days, settled paid calls and USD by settlement network. Our own wallets, canary and test traffic, free proof-of-work calls and calls with no paying wallet are left out. A count of 1 or 2 reads \"<3\", and a month with fewer than 3 paying wallets publishes that alone. The method is stated in the method field. Refreshed on a timer; asOf says when.",
      tags: ["transparency"],
      responses: {
        200: { description: "The scorecard.", content: { "application/json": { schema: { type: "object", required: ["asOf", "months", "method"], properties: { asOf: { type: "string", format: "date-time" }, months: { type: "array", items: { type: "object" } }, method: { type: "object" } } } } } },
        503: { description: "Not computed yet; retry after Retry-After seconds." },
      },
    },
  };
  paths["/api/reputation"] = {
    get: {
      operationId: "getSellerReputation",
      security: [],
      summary: "One outside seller's reputation, measured by this server",
      description: "Free. What this server's own crawl and its router's own paid calls measured about one outside x402 seller over a rolling 30-day window: manifest uptime, paywall (402) uptime, responsiveness of the 402, price matches listing (the live 402 price against the price the seller's own documents list) and delivery (measured from purchases Agent402's router made for buyers), with age. This is the summary: a verdict and one word per metric (high at a score of 0.9 or more, medium at 0.6 or more, low under it, or not-enough-data below the metric's minimum sample) with its last measurement and how many readings it holds against the minimum it needs (readings, readingsNeeded, moreNeeded and a sentence in state; delivery without a count), and no score. The paid seller-reputation tool (GET /api/seller-reputation) returns the scores, sample sizes, methods, latency buckets, per-route outcomes and day-by-day history behind each word. No metric counts payments or buyers: router purchases, our own wallets and test traffic are never buyer evidence, and settlement counts are not part of the record. Per-route rows are capped (returned, matched, complete and truncated say so). Computed off the request path by a scheduled pass.",
      tags: ["transparency"],
      parameters: [{ name: "seller", in: "query", required: true, description: "The seller's host or origin, as /api/index?seller= takes it.", schema: { type: "string", maxLength: 512 } }],
      responses: {
        200: { description: "The seller's reputation summary.", content: { "application/json": { schema: { type: "object", required: ["seller", "reputation", "tools"], properties: { seller: { type: "string" }, reputation: { type: "object" }, reputationDetail: { type: "string" }, tools: { type: "array", items: { type: "object" } }, returned: { type: "integer" }, matched: { type: "integer" }, complete: { type: "boolean" }, truncated: { type: "boolean" } } } } } },
        400: { description: "No seller named, or one longer than 512 characters." },
        404: { description: "The seller is not in this server's index (or names this server's own host)." },
        503: { description: "The index is still loading; retry after Retry-After seconds." },
      },
    },
  };
  paths["/api/payee-screen"] = {
    get: {
      operationId: "getPayeeScreen",
      security: [],
      summary: "Whether a payee address is on the OFAC SDN list",
      description: "Free. The sanctions check the local install (agent402-mcp pay.fetch) makes before it pays another seller from the user's own wallet: whether one payee address is on the OFAC SDN list this server holds. The answer is yes or no only; it names no entity. Nothing about the address or the caller is kept. A screening aid, not a compliance determination.",
      tags: ["transparency"],
      parameters: [{ name: "address", in: "query", required: true, description: "The payee address: 0x-prefixed EVM, or a chain address (base58, base32 or bech32).", schema: { type: "string", maxLength: 128 }, example: "0x000000000000000000000000000000000000dEaD" }],
      responses: {
        200: { description: "The screen's answer.", content: { "application/json": { schema: { type: "object", required: ["address", "listed", "list", "loaded"], properties: { address: { type: "string" }, listed: { type: "boolean" }, list: { type: "string" }, loaded: { type: "boolean" } } } } } },
        400: { description: "No address, or one that is not an address shape." },
        429: { description: "Too many screens from this address; retry after Retry-After seconds." },
        503: { description: "The list is not loaded, so the address cannot be screened now; this is not a \"not listed\" answer." },
      },
    },
  };
  // The one-time Buy USDC link (src/onramp-session.js), only while its route
  // is registered (src/onramp-offer.js onrampOffered).
  if (onrampOffered()) paths[ONRAMP_SESSION_PATH] = {
    post: {
      operationId: "createOnrampSession",
      security: [],
      summary: "A one-time link to buy USDC for a wallet",
      description: `${BUY_USDC_LINE} For a wallet short of funds on Base or Solana: answers a link to Coinbase's own page to buy USDC for that one address, to fund the wallet for the rails it already pays on. Open it in a browser (not a frame). The link works once and expires in ${BUY_USDC_EXPIRES_SECONDS / 60} minutes, so ask for one only when someone will use it. ${BUY_USDC_PROOF} The message is a sign-in message for this site (EIP-191 personal_sign on base; an Ed25519 signature of its UTF-8 bytes, base58, on solana); each challenge works once and expires in ${BUY_USDC_EXPIRES_SECONDS / 60} minutes. ${BUY_USDC_TERMS} Agent402 never receives the money and keeps no record of the address. A refused payment's 402 carries nextStep.buyUsdc with this request for the paying wallet. JSON only; not served to pages on other sites. Guide: ${BUY_USDC_GUIDE_PATH}.`,
      tags: ["payment"],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["address"], properties: { address: { type: "string", maxLength: 64, description: "The wallet's public address: 0x-prefixed on base, base58 on solana." }, network: { type: "string", enum: ["base", "solana"], default: "base" }, message: { type: "string", maxLength: 2048, description: "The challenge message from the 401, unchanged. Omit it (and signature) to ask for a challenge." }, signature: { type: "string", maxLength: 200, description: "The wallet's signature of message: 0x + 130 hex on base, a 64-byte Ed25519 signature in base58 on solana." } } }, example: { address: "0x000000000000000000000000000000000000dEaD", network: "base" } } } },
      responses: {
        200: { description: "The one-time link.", content: { "application/json": { schema: { type: "object", required: ["onrampUrl", "network", "asset", "singleUse", "expiresInSeconds"], properties: { onrampUrl: { type: "string", format: "uri" }, network: { type: "string" }, asset: { type: "string", enum: ["USDC"] }, singleUse: { type: "boolean" }, expiresInSeconds: { type: "integer" }, note: { type: "string" } } } } } },
        400: { description: "An unknown network, an address that is not that network's shape, or a signature that is not a signature's shape." },
        401: { description: "No signature yet: the body carries challenge.message to sign with this wallet. Or the signed challenge is refused (code names why: wrong_challenge, expired, bad_message, bad_signature, challenge_used)." },
        403: { description: "A browser request from a page on another site." },
        415: { description: "A body that is not JSON." },
        429: { description: "Too many links from this address; retry after Retry-After seconds." },
        503: { description: "A link could not be made just now; retry after Retry-After seconds." },
      },
    },
  };
  // A credits key topped up from a wallet (src/credits-purchase.js), only
  // while that route sells (src/credits-sales.js creditsApiPurchaseOn).
  if (creditsApiPurchaseOn()) {
    const keyParam = { name: "X-Api-Key", in: "header", required: true, schema: { type: "string" }, description: "The credits key to top up (a402_...). Never sent in a URL." };
    const purchaseSchema = { type: "object", required: ["id", "status", "statusUrl"], properties: { id: { type: "string" }, status: { type: "string", enum: ["credited", "processing", "failed", "refund_owed", "held", "awaiting_payment"] }, pack: { type: "string" }, keyId: { type: "string" }, termsVersion: { type: "string" }, statusUrl: { type: "string" }, creditedUsd: { type: "string" }, paidUsd: { type: "string" }, balanceUsd: { type: ["number", "null"] }, currency: { type: "string" }, reference: { type: "string", description: "The payment's transaction on Tempo." }, charged: { type: "boolean" }, reason: { type: "string" } } };
    paths[CREDITS_PURCHASE_PATH] = {
      post: {
        operationId: "topUpCreditsKey",
        security: [],
        summary: "Top up a credits key from a wallet",
        description: `Adds one fixed pack to a credits key you already hold (one bought for business use), paid in stablecoins on Tempo over MPP at the pack's price, with no fee. The first request answers 402 with one tempo charge challenge per accepted stablecoin; pay one with a signed transaction and send the same request again with the credential in Authorization: Payment. A top-up paid from a wallet is final and is not refunded on request. The plain-text how-to is at ${CREDITS_PURCHASE_PATH}/setup.`,
        tags: ["payment"],
        parameters: [keyParam, { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", maxLength: 256 }, description: "New for each purchase. The same value again returns that purchase's answer and never a second payment." }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["pack", "terms"], properties: { pack: { type: "string", description: "The pack to add: a pack id from /api/pricing (credits.packs), such as credits-10." }, terms: { type: "string", description: `The current terms version (${creditsTermsVersion()}), which this request accepts for the purchase.` } } } } } },
        responses: {
          200: { description: "The pack was added to the key. Carries a Payment-Receipt header.", content: { "application/json": { schema: purchaseSchema } } },
          202: { description: "The payment is being confirmed; read the purchase at its statusUrl.", content: { "application/json": { schema: purchaseSchema } } },
          400: { description: "A missing Idempotency-Key, an unknown pack, or a terms version that is not the current one (the answer names it)." },
          401: { description: "No key, or an unknown one." },
          402: { description: "Payment required: WWW-Authenticate carries the tempo charge challenges. Also answers a payment that was refused before it was sent." },
          403: { description: "The key cannot be topped up this way (the answer's code says why); topping up by card stays available." },
          409: { description: "The balance cannot take the pack (the answer names the room left), or the key is closed to top-ups." },
          413: { description: "A body larger than the route reads." },
          503: { description: "Not available just now. A purchase already begun keeps its status: read it at the status address." },
        },
      },
    };
    paths[`${CREDITS_PURCHASE_PATH}/{id}`] = {
      get: {
        operationId: "getCreditsTopUp",
        security: [],
        summary: "The state of one top-up",
        description: "The purchase the POST answered, read with the same key.",
        tags: ["payment"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, keyParam],
        responses: {
          200: { description: "The purchase.", content: { "application/json": { schema: purchaseSchema } } },
          401: { description: "No key, or an unknown one." },
          404: { description: "No such purchase on this key." },
        },
      },
    };
  }
  paths["/api/router-benchmarks"] = {
    get: {
      operationId: "getRouterBenchmarks",
      security: [],
      summary: "Router benchmarks: measured outcomes across outside sellers, in aggregate",
      description: "Free. Aggregates over the 30-day reputation records this server holds: the share of the router's recorded purchases an outside seller answered 200 after taking the payment, and the measured uptime, 402 responsiveness and price-match scores of the sellers the router bought from beside the indexed sellers it did not buy from. No seller is named; a statistic is published only when at least five sellers are scored on it and otherwise reads not-enough-data; no field counts payments, purchases, buyers or settlements. /api/reputation?seller= holds one seller's own record.",
      tags: ["transparency"],
      responses: {
        200: { description: "The benchmark document.", content: { "application/json": { schema: { type: "object", required: ["benchmark", "recordState", "windowDays", "delivery", "cohorts", "comparison", "legend"], properties: { benchmark: { type: "string" }, recordState: { type: "string", enum: ["ready", "loading", "not-measured-here"] }, windowDays: { type: "integer" }, minCohortSellers: { type: "integer" }, delivery: { type: "object" }, cohorts: { type: "object" }, comparison: { type: "object" }, legend: { type: "string" } } } } } },
        503: { description: "The benchmark could not be computed right now; retry after Retry-After seconds." },
      },
    },
  };
  // The seller index's own read: the page of sellers, and one seller's row.
  // The row's price, error and staleness fields are named here so a client
  // need not learn them from a sample.
  paths["/api/index"] = {
    get: {
      operationId: "getSellerIndex",
      security: [],
      summary: "The seller index: a page of indexed sellers, or one seller's row",
      description: `Free. Without parameters, one page of the outside sellers this server has crawled (paged; the answer says how many pages). With ?seller=<host>, that seller's own row: its routes, crawl outcome, paywall reading, reputation summary and the router's verdict per route. Each route row carries priceUsd, its price as a number of US dollars per call (0 with priceKnown false when no price could be read), beside price, the same price as the text it was listed with, whose format varies by seller. A row whose last read failed carries error (one sentence), errorKind (seller-answer for what the seller's host answered, our-read-incomplete for a read of ours that did not finish), errorCause (one of: ${Object.keys(CRAWL_ERROR_CAUSES).join(", ")}, or other), errorSummary (the cause in plain words) and, when error replaced a parser's own message, errorDetail with that message; the error stays until a later read succeeds. stale is true on a row not re-read within ${Math.round(LISTING_STALE_AFTER_MS / 3_600_000)} hours of the index's newest read: it then reads health 0 and routable false until its next completed read. A host the index holds no entry for answers 404 with listed false, state (waiting-in-line, being-read, registered-not-listed, discovered-not-listed, testnet-only, removed, moved, released or not-listed), stateNote, its place when it is waiting in line, and howToGetListed.`,
      tags: ["transparency"],
      parameters: [
        { name: "seller", in: "query", required: false, description: "One seller's host or origin; answers that seller's row instead of a page.", schema: { type: "string", maxLength: 512 } },
        { name: "page", in: "query", required: false, description: "The page of sellers to read, from 1.", schema: { type: "integer", minimum: 1 } },
      ],
      responses: {
        200: { description: "A page of sellers, or one seller's row.", content: { "application/json": { schema: { type: "object", properties: {
          sellers: { type: "array", items: { type: "object" }, description: "Present on a page: one row per seller." },
          origin: { type: "string", description: "Present on one seller's row." },
          health: { type: "number", description: "The share of the last crawl outcomes that found routes; 0 on a stale row." },
          routable: { type: "boolean" },
          stale: { type: "boolean", description: "True when the row was not re-read within the stale bound." },
          staleNote: { type: "string" },
          error: { type: ["string", "null"], description: "What the last failed read found, kept until a later read succeeds." },
          errorKind: { type: "string", enum: ["seller-answer", "our-read-incomplete"] },
          errorCause: { type: "string", description: "A stable code for the cause." },
          errorSummary: { type: "string", description: "The cause in plain words." },
          errorDetail: { type: "string", description: "The parser's own message, when error replaced it." },
          tools: { type: "array", items: { type: "object", properties: {
            route: { type: ["string", "null"] },
            method: { type: ["string", "null"] },
            price: { type: ["string", "number", "null"], description: "The price as listed text; its format varies by seller. Kept for clients that already read it." },
            priceUsd: { type: "number", description: "The price in US dollars per call, as a number; 0 with priceKnown false when no price could be read." },
            priceKnown: { type: "boolean" },
            priceVaries: { type: "boolean", description: "Present and true when the price depends on the request, so price is one of several." },
            priceFromUsd: { type: "number", description: "With priceVaries: the lowest price known for the route, in US dollars." },
          } } },
        } } } } },
        404: { description: "The index holds no entry for this host: listed false, with state, stateNote and howToGetListed.", content: { "application/json": { schema: { type: "object", required: ["error", "seller", "listed"], properties: { error: { type: "string" }, seller: { type: "string" }, listed: { type: "boolean" }, state: { type: "string", enum: ["waiting-in-line", "being-read", "registered-not-listed", "discovered-not-listed", "testnet-only", "removed", "moved", "released", "not-listed"] }, stateNote: { type: "string" }, queued: { type: "boolean" }, place: { type: "integer" }, waiting: { type: "integer" }, howToGetListed: { type: "object" } } } } } },
        503: { description: "The index is still loading; retry after Retry-After seconds." },
      },
    },
  };
  paths["/api/index/validate"] = {
    post: {
      operationId: "validateSellerDocuments",
      security: [],
      summary: "Check a pasted manifest, OpenAPI document or 402 answer before registering",
      description: "Free. Reads what is pasted with the readers a registration uses and answers the same causes in the same words, says what would stop a buyer from paying, and compares the documents with each other (price, payTo, network, method). Nothing is fetched, listed or stored, so a document for a localhost, http or testnet build can be checked. The origin is only the base that relative routes are read against. A body is at most 512 KB; 20 checks a minute and 200 an hour per caller.",
      tags: ["transparency"],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: {
        origin: { type: "string", maxLength: 512, description: "The base your routes are read against. It is not fetched." },
        manifest: { type: ["object", "string"], description: "Your /.well-known/x402 document, as JSON or its text." },
        openapi: { type: ["object", "string"], description: "Your OpenAPI document, as JSON or its text." },
        paymentRequired: { type: ["object", "string"], description: "A 402 answer of a paid route, or the whole raw HTTP answer as text with its headers. Name its url and method to have it compared with that route in the documents.", properties: { status: { type: "integer" }, url: { type: "string" }, method: { type: "string" }, headers: { type: "object" }, body: { type: ["object", "string"] } } },
      } }, example: { origin: "https://api.example.com", manifest: { x402Version: 2, name: "Your API", resources: [{ resource: "https://api.example.com/v1/quote", method: "POST", description: "A price quote", accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] }] } } } } },
      responses: {
        200: { description: "The checks ran: ok, one entry per pasted document under checks, and the causes in error when a check failed.", content: { "application/json": { schema: sellerCheckAnswer() } } },
        400: { description: "No document was pasted, or the origin is not a URL." },
        413: { description: "The body is larger than 512 KB." },
        429: { description: "The caller's limit; retry after Retry-After seconds." },
      },
    },
  };
  paths["/api/index/check"] = {
    post: {
      operationId: "checkSellerLive",
      security: [],
      summary: "Check a live origin before registering, with nothing listed",
      description: "Free. Reads the origin's /.well-known/x402, and its /openapi.json when there is no manifest or the manifest gives no price, as a list of bare addresses does. It asks one priced route for its 402, unpaid, with the example input the documents publish for it, then answers as /api/index/validate does. Nothing is paid, listed or stored. robots.txt is honored for everything but the manifest. 10 calls an hour per caller, and each host has an hourly allowance of reads per caller.",
      tags: ["transparency"],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["origin"], properties: { origin: { type: "string", maxLength: 300, description: "Your API's public https origin, or its bare host name." } } }, example: { origin: "https://<your-api-host>" } } } },
      responses: {
        200: { description: "The checks ran on what the origin served. `read` lists each address read and what it answered.", content: { "application/json": { schema: sellerCheckAnswer({ read: { type: "array", items: { type: "object", properties: { url: { type: "string" }, method: { type: "string" }, result: { type: "string" }, sent: { type: "string", description: "Present when the request carried the example input your documents publish." } } } }, not402: { type: "string", description: "Why no 402 was read, when none was." } }) } } },
        400: { description: "No public https origin was named, or it is a placeholder host." },
        410: { description: "The origin was removed from the index, so it is not read." },
        422: { description: "The origin served neither document; `read` says what each address answered." },
        429: { description: "The caller's hourly limit, or this host's reads for now; retry after Retry-After seconds." },
        503: { description: "The removal list is still loading; retry after Retry-After seconds." },
        504: { description: "The origin did not answer in time." },
      },
    },
  };
  paths["/api/index/register"] = {
    post: {
      operationId: "registerSeller",
      security: [],
      summary: "List an x402 API on the open index, or move a listing to a new host",
      description: "Free, no account. Reads the origin's documents and routes and lists it when one of them names a paid mainnet route. Call it again after a change to have them re-read. To move a listing, register the new origin with `replaces` naming the old one; the answer says whether the first-listed date carries over. /api/index/owner-choice removes a listing. 5 calls an hour per caller.",
      tags: ["transparency"],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["origin"], properties: { origin: { type: "string", maxLength: 300, description: "Your API's public https origin (or origin and app path), or its bare host name." }, replaces: { type: "string", maxLength: 300, description: "The origin this one replaces, when you move a listing." }, ...(freePreviewOn() ? { freePreview: { type: ["string", "null"], maxLength: FREE_PREVIEW_URL_MAX, description: FREE_PREVIEW_OPENAPI_FIELD } } : {}) } }, example: { origin: "https://<your-api-host>" } } } },
      responses: {
        200: { description: "listed true with what was read, or, while the submission list is full, queued with the place in line.", content: { "application/json": { schema: { type: "object", properties: { listed: { type: "boolean" }, origin: { type: "string" }, queued: { type: "boolean" }, place: { type: "integer" }, error: { type: "string" }, ...(freePreviewOn() ? { freePreview: { type: "object", description: FREE_PREVIEW_REGISTER_ANSWER } } : {}) } } } } },
        202: { description: "The read is taking longer; it finishes in the background. Ask again after Retry-After seconds." },
        400: { description: "No public https origin was named, or it is a placeholder host." },
        410: { description: "The origin was removed from the index." },
        422: { description: "Nothing was listed: listed false, with the cause in error and the free check to run." },
        429: { description: "The caller's hourly limit, or registration is busy; retry after Retry-After seconds." },
        503: { description: "The removal list is still loading; retry after Retry-After seconds." },
      },
    },
  };
  paths["/api/index/owner-choice"] = {
    post: {
      operationId: "applySellerListingChoice",
      security: [],
      summary: "A seller removes its own listing, or stays listed while the router does not buy from it",
      description: "Free, no account and no email. The origin serves a plain text file at /.well-known/agent402-removal.txt holding one word: remove (the origin leaves the index), list-only (it stays listed and buyers pay it directly; the router does not buy from it) or listed (lifts a choice this file made earlier). This call reads that file once and applies the word. The file is the proof that the caller runs the host. 10 calls an hour per caller.",
      tags: ["transparency"],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["origin"], properties: { origin: { type: "string", maxLength: 300, description: "The exact https origin that serves the file, or its bare host name." } } }, example: { origin: "https://<your-api-host>" } } } },
      responses: {
        200: { description: "The word was applied (or was already in force).", content: { "application/json": { schema: { type: "object", required: ["ok", "origin", "applied", "changed"], properties: { ok: { type: "boolean" }, origin: { type: "string" }, applied: { type: "string", enum: ["remove", "list-only", "listed"] }, changed: { type: "boolean" }, note: { type: "string" }, status: { type: "string" } } } } } },
        400: { description: "No origin, or a placeholder host." },
        404: { description: "The origin serves no file at that path; nothing was changed." },
        409: { description: "The origin was removed by the operator, which the file does not lift." },
        422: { description: "The file's first line is not one of the three words; nothing was changed." },
        429: { description: "The caller's hourly limit; retry after Retry-After seconds." },
        502: { description: "The origin did not answer the read; nothing was changed." },
        503: { description: "The choice could not be stored; retry after Retry-After seconds." },
      },
    },
  };
  paths["/api/reputation/recheck"] = {
    post: {
      operationId: "recheckSellerReputation",
      security: [],
      summary: "Ask for a fresh measurement of one indexed seller",
      description: "Free. Schedules the crawl to read the seller on its next cycle, inside the seller's own per-operator crawl budget (one of its places that cycle, never an extra read; a Retry-After or daily budget it set still applies); the next reputation pass folds that read in. One accepted request per seller every 6 hours: a repeat inside that span answers the request already scheduled and changes nothing. Limited per caller.",
      tags: ["transparency"],
      parameters: [{ name: "seller", in: "query", required: false, description: "The seller's host or origin, as on /api/reputation?seller= (or send it in the body).", schema: { type: "string", maxLength: 512 } }],
      requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { seller: { type: "string", maxLength: 512, description: "The seller's host or origin, when not sent as ?seller=." } } }, example: { seller: "seller.example" } } } },
      responses: {
        202: { description: "Scheduled: when the crawl reads the seller (crawlBy) and when the record shows it (recordBy).", content: { "application/json": { schema: { type: "object", required: ["seller", "status", "accepted", "requestedAt", "crawlBy", "recordBy"], properties: { seller: { type: "string" }, status: { type: "string", enum: ["scheduled"] }, accepted: { type: "boolean" }, requestedAt: { type: "string", format: "date-time" }, crawlBy: { type: "string", format: "date-time" }, recordBy: { type: "string", format: "date-time" }, nextAcceptedAt: { type: "string", format: "date-time" }, lastRecheckedAt: { type: ["string", "null"], format: "date-time" } } } } } },
        400: { description: "No seller named, or one longer than 512 characters." },
        404: { description: "The seller is not in this server's index (or names this server's own host)." },
        429: { description: "The caller's hourly limit; retry after Retry-After seconds." },
        503: { description: "The index is still loading, reputation is not measured on this server, or the store could not record the request; retry after Retry-After seconds." },
      },
    },
  };
  // Instance-wide MPP offer, read from the same config the 402 middlewares read.
  const mppShort = mppOfferShortProse();
  return withoutUnreferencedComponents({
    openapi: "3.1.0",
    info: {
      // The title is what x402scan, MPPScan and every OpenAPI-reading
      // directory display as OUR NAME, so it is the plain product name; the
      // tagline (both wires, x402 + MPP) lives in the description below.
      title: "Agent402.tools",
      // package.json's version (src/server-version.js), the release running.
      version: SERVER_VERSION,
      description:
        // Template literal, not a plain string: this is the spec description
        // every crawler and directory reads, and as a quoted string it shipped
        // a literal ${RAILS_OR} to production.
        // The front door's lead first (src/front-door-copy.js: the card only
        // while credits are on sale), then the first call.
        `${frontDoorLead({ mpp: Boolean(mppShort) })}${cardPaySentence(baseUrl) ? ` ${cardPaySentence(baseUrl)}` : ""} ${frontDoorOneLine(originCatalog)} ${leadSentence({ mpp: Boolean(mppShort), receipts: receiptsServed() })} ${SUPPORT_LINE} The open-source, self-hostable applied layer of Agentic Finance - agents paying and getting paid over x402 and MPP: machine-payable web tools for AI agents in one place (browser, search, PDFs, images, live data, payment helpers) - the whole catalog is open and runnable yourself. Each priced operation is paid per call over x402 (${RAILS_OR}; identity-bound and long-running operations take EVM chains only, and each operation's description names its own rails)${mppShort ? `, or over MPP (Machine Payments Protocol: ${mppShort})` : ""} - no signup, no API keys - the first request returns HTTP 402 carrying ${mppShort ? "both offers, an x402 or mppx client pays" : "the offer, an x402 client pays"} and retries - or free with proof-of-work. Also the open x402 index, Smart Order Router and MPP marketplace. Free discovery: GET /api/pricing, GET /llms.txt. Multi-tool workflows: GET /api/skill-packs.json.${awsPresence() ? ` ${awsBillSentence(`${baseUrl}${awsPresence().guidePath}`)}` : ""}`,
      // Email doubles as x402scan's ownership-verification signal; it is the
      // same public maintainer contact the /.well-known/x402 manifest names.
      contact: isHostedService(baseUrl) ? { name: "Havok Holdings LLC", email: "help@agent402.tools", url: baseUrl } : { ...(operatorIdentity(baseUrl).name ? { name: operatorIdentity(baseUrl).name } : {}), ...(operatorIdentity(baseUrl).contactEmail ? { email: operatorIdentity(baseUrl).contactEmail } : {}), url: baseUrl },
      // The terms every paid and free call is made under (the same URL the
      // x402 manifest, every 402 body and the MCP connector name), and the
      // server's own license.
      termsOfService: `${baseUrl}/terms`,
      license: { name: "AGPL-3.0-or-later", identifier: "AGPL-3.0-or-later" },
      // Agent-facing quickstart read by MPP/x402 discovery crawlers
      // (info.x-guidance in MPPScan's audit).
      "x-guidance":
        // Scoped to the operations that carry x-price: discovery paths such as
        // /api/find, /api/route, /api/index and /api/pricing are free and are
        // not pay-per-call. No credits sentence: credit sales are off by
        // default (CREDITS_SALES), so "buy at /credits" is not an instruction
        // an agent can follow.
        `Every operation in this document that carries x-price is pay-per-call: request it unauthenticated, read the 402 (x402 PAYMENT-REQUIRED or MPP WWW-Authenticate: Payment), pay and retry.${offerGateSentence ? ` ${offerGateSentence}` : ""}${cashcatGuidanceSentence()} Find the right tool with GET /api/find?q=<task> and read prices at GET /api/pricing, both free (its payment.premiumUsdByNetwork names a chain's settlement premium, added to every price quoted on that chain, and payment.minPriceUsdByNetwork a chain's floor; an operation's x-payment-info carries the premium too); many tools also accept free proof-of-work (GET /api/pow). ${PAID_LIMITS_GUIDANCE(baseUrl)} To call a model, use the metered routes (${meteredRoutesInline().replace(/`/g, "")}), the default. ${meteredQuoteSentence().replace(/`/g, "")} ${flatTiersLine().replace(/`/g, "")} Retries: an Idempotency-Key header works on every paid operation, listed in its parameters or not: it replays a served paid answer (up to ${IDEM_MAX_BODY_LABEL}, except a stream) without a second charge, and a request first sent without one is replayed to the same signed EVM payment (X-Replayed-Answer: 1), and an answer bought under a key is returned only with that key.`,
    },
    externalDocs: { description: "How to call and pay for a tool, with examples", url: `${baseUrl}/docs` },
    servers: [{ url: baseUrl }],
    // Ownership proofs (src/ownership-proofs.js): only verified ones, and only
    // when configured; absent otherwise.
    ...(Array.isArray(ownershipProofs) && ownershipProofs.length ? { "x-discovery": { ownershipProofs: ownershipProofs.slice() } } : {}),
    // These exist ONLY so the openapi-resolve-refs tool's example (which
    // embeds a mini-spec whose `$ref`s point at #/components/...) resolves
    // against THIS document's root too. Naive ecosystem dereferencers (e.g.
    // dereference-json-schema, used by MPPScan's @agentcash/discovery crawler)
    // walk the whole document and resolve every `$ref` from the root — a
    // dangling pointer CRASHES them and kills our entire listing. The
    // definitions mirror the example's own components byte-for-byte, so a
    // resolver that inlines them changes nothing semantically.
    // test-openapi-coverage locks "every $ref in the spec resolves".
    // A document where nothing names one of them (a subset without that
    // tool) is served without it (src/openapi-components.js).
    components: {
      schemas: { User: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } } },
      parameters: { UserId: { name: "id", in: "path", required: true, schema: { type: "string" } } },
      // The two replay markers a 200 may carry (src/idempotency.js).
      headers: {
        IdempotentReplay: { description: `true when this 200 was replayed from the first answer to the same buyer, route and body (an Idempotency-Key or the x402 payment-identifier extension, ${KEYED_REPLAY_WHO}; or a re-sent EVM payment): no handler ran and nothing settled again.`, schema: { type: "string", enum: ["true"] } },
        ReplayedAnswer: { description: "1 when the replay was keyed on a re-sent signed EVM payment (same nonce, route and body) and the first copy had no Idempotency-Key; an answer bought under a key is returned only with that key. A file is kept only for a call that carried an Idempotency-Key. Not on identity-bound routes, routes with a lasting effect or streamed calls.", schema: { type: "string", enum: ["1"] } },
        // A wallet-paid answer kept under its payment alone, and its replay.
        KeptAnswer: { description: `${KEPT_ANSWER_SENTENCE} This header marks such an answer sent without a key, and its replay (x402, or MPP's evm method). Never with an Idempotency-Key or the x402 payment-identifier extension, a credits key or a proof-of-work solve, nor on identity-bound routes, routes with a lasting effect, streamed calls or files.`, schema: { type: "string", enum: [KEPT_ANSWER_VALUE] } },
      },
      securitySchemes: {
        x402: { type: "apiKey", in: "header", name: "PAYMENT-SIGNATURE", description: "x402 v2 payment payload (USDC, EIP-3009 authorization) - answer to the 402's PAYMENT-REQUIRED header." },
        mpp: { type: "http", scheme: "Payment", description: "MPP (Machine Payments Protocol) credential answering the 402's WWW-Authenticate: Payment challenge (evm/charge, tempo/charge, stripe/charge)." },
        // Purchase is offered only while credits are on sale (CREDITS_SALES);
        // a key already issued keeps working either way.
        creditsKey: { type: "http", scheme: "bearer", bearerFormat: "a402_<key>", description: `Prepaid credits key (Authorization: Bearer a402_<key>), accepted on any paid operation except the wallet-identity-bound ones and the operations that buy from an outside seller (the router's execute tiers, seller-payability, decide-execute and the flight routes), which are paid with a wallet. The list price is held before the call and debited only on ${SUCCESS_ANSWER}; read the remaining balance at GET /api/credits/balance with the same header.${creditsSalesEnabled() ? " New keys are sold at /credits." : " New credits are not on sale; a key already issued keeps working."}` },
      },
    },
    // MPP discovery (paymentauth.org draft-payment-discovery) service-level
    // metadata — MPPScan and MPP-aware agents read this from /openapi.json.
    "x-service-info": {
      categories: ["data", "search", "media", "compute", "developer-tools"],
      docs: {
        homepage: baseUrl,
        llms: `${baseUrl}/llms.txt`,
        apiReference: `${baseUrl}/openapi.json`,
      },
    },
    tags: [
      ...Object.entries(CATEGORIES).map(([k, v]) => ({ name: k, description: k === "llm" ? `${v.label}. ${gatewayProductSentence({ receipts: receiptsServed() })}` : v.label })),
      { name: "workflows", description: "Curated multi-tool workflows (skill packs) - task-level templates that compose catalog tools." },
      { name: "transparency", description: "Figures about this service computed from its own ledgers." },
    ],
    paths,
    // Every operation names its accepted other names for a required field in
    // `x-agent402-input-aliases` (src/input-aliases.js). A client that checks
    // required fields before it pays (agent402-mcp) runs that check only
    // against a document carrying this mark: a server without it may accept
    // names the client cannot see, so the client leaves the call to it.
    "x-agent402-input-aliases-version": 1,
    // Top-level extension so OpenAPI consumers can enumerate workflows without
    // scanning paths. Same `promptName == slug` contract as the other surfaces.
    // MPP start here: fast, low-priced routes that offer the tempo challenge,
    // in the order a new MPP client might try them.
    "x-mpp-flagship": mppFlagship.map((r) => ({ order: r.order, slug: r.slug, method: r.method, path: r.path, price: r.price, why: r.why })),
    "x-skill-packs": SKILL_PACKS.map((p) => ({
      slug: p.slug,
      title: p.title,
      toolCount: (p.toolSlugs || []).length,
      promptName: p.slug,
    })),
  });
}
