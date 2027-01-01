import { freePreviewOn, FREE_PREVIEW_LLMS_LINE } from "./seller-free-preview-copy.js";
import { requestNotice, searchNotice } from "./demand-notices.js";
import { bundledDocsShown, isHostedService, operatorIdentity } from "./operator-identity.js";
import { maxOf, minOf } from "./spread-safe.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { sponsoredLlmsParagraph } from "./sponsored-listing-copy.js";
import { sellerAdMentionText } from "./seller-ads-copy.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { LEGAL_ENTITY_SENTENCE } from "./legal-entity.js";
import { gatewayProductSentence } from "./gateway-product-copy.js";
import { receiptsServed, RECEIPT_HEADER, RECEIPT_KEYS_PATH, RECEIPT_VERIFY_PATH, RECEIPT_SSE_COMMENT, RECEIPT_URL_HEADER, RECEIPT_FETCH_PATH } from "./receipt-signing.js";
import { RECEIPT_FETCH_DAYS } from "./receipt-store.js";
import { CONFORMANCE_PATH } from "./conformance-path.js";
import { receiptLogListed, RECEIPT_LOG_PAGE_PATH, RECEIPT_LOG_LIST_PATH } from "./receipt-log-switch.js";
import { GUIDE_SITE, GUIDE_SITE_NAME, guideText } from "./ask402-links.js";
import { REFUND_TERMS_PATH } from "./refund-terms-path.js";
import { TOOL_RELIABILITY_PATH, TOOL_RELIABILITY_WINDOW_HOURS, TOOL_RELIABILITY_MIN_SAMPLE, toolReliabilityEnabled } from "./tool-reliability.js";
import { smallHeaderLimitText } from "./payment-required-compact.js";
import { whyPointsPlain } from "./why.js";
import { networkPriceFloors } from "./network-floors.js";
import { PAYMENT_RETRY_VERBS_NOTE } from "./tool-error-fields.js";
import { publicPremiumClause as premiumClause, capDroppedSentence } from "./public-networks.js";
import { a2aEnabled, A2A_PATH, A2A_VERSION } from "./a2a-switch.js";
import { requestBoardOn, BOARD_PAGE_PATH, BOARD_FEED_PATH } from "./request-board-switch.js";
import { BOARD_LLMS_LINE, BOARD_LLMS_SHORT } from "./request-board-copy.js";
import { erc8004AgentId, ERC8004_IDENTITY_REGISTRY } from "./tools/a2a-card.js";
import { toolList, CATEGORIES } from "./pages.js";
import { isComputePayable, POW_DIFFICULTY } from "./pow.js";
import { freeToolPaths } from "./free-tool-pages.js";
import { X402_STATS_PATH } from "./x402-stats-page.js";
import { guideSlugs } from "./guides.js";
import { skillSlugs, SKILL_PACKS, PACK_PRICES, PACK_PRICE_RANGE, skillPackOfToolSlug, packPriceUnit } from "./skills.js";
import { tierBaseOf } from "./tier-canonical.js";
import { blogPosts } from "./blog.js";
import { integrationSlugs } from "./integration-pages.js";
import { listedPlatformIntegrations } from "./platform-integrations.js";
import { awsPresence, awsBillSentence, AWS_BILL_HEADING } from "./aws-presence.js";
import { onrampOffered, BUY_USDC_LINE, BUY_USDC_EXPIRES_SECONDS, BUY_USDC_GUIDE_PATH, BUY_USDC_TERMS } from "./onramp-offer.js";
import { ONRAMP_SESSION_PATH } from "./onramp-session.js";
import { LEARN, learnSlugs } from "./learn.js";
import { RAILS, RAILS_OR, countWord, railNotOffered } from "./rails.js";
import { IDEM_MAX_BODY_LABEL, KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE } from "./idempotency-limits.js";
import { gatewayOfferPublic } from "./gateway-nanopayments.js";
import { batchOfferPublic } from "./batch-settlement.js";
import { mppSessionOfferPublic, mppSessionsConfigured, MPP_SESSIONS_GUIDE_SLUG } from "./mpp-sessions.js";
import { offersServed, offerPostQuantumOn, OFFER_BODY_FIELD, OFFER_PQ_BODY_FIELD, OFFER_JWKS_PATH, OFFER_DID_PATH, OFFER_VERIFY_PATH } from "./offer-signing.js";
import { CHAIN_PAGES, thinChainKeys } from "./market-page.js";
import { robinhoodAssetText } from "./cashcat-accept.js";
import { EXEC_TIERS } from "./tools/route-execute.js";
import { stripeEnabled } from "./mpp-stripe.js";
import { mppMethodsProse, mppMethodsSummary, visaCliMppSentence } from "./mpp-offers.js";
import { mppOfferGateClause, mppOfferGateSentence } from "./mpp-offer-gate.js";
import { leadSentence, SUPPORT_LINE } from "./positioning.js";
import { frontDoorLead, cardPaySentence, FEATURED_TOOLS } from "./front-door-copy.js";
import { OWN_SURFACE_SOURCES } from "./sale-source.js";
import { DEFAULT_PAYER_SHORT, LOCAL_WALLET_ID } from "./default-payer.js";
import { AGENT402_MCP_VERSION, PLAIN_TOOL_NAMES_VALUE, plainToolName } from "./mcp-flagship.js";
/** The npm server line's default-payer tail (/llms-full.txt only: the short index drops it to stay under its bound). */
const payerLlmsTail = (baseUrl) => ` ${DEFAULT_PAYER_SHORT} (\`pay.fetch\`, local install only: ${baseUrl}/start#${LOCAL_WALLET_ID})`;
import { taskTableMarkdown } from "./task-table.js";
import { mppFlagshipLlmsBlock } from "./mpp-flagship.js";
import { TYPICAL_PRICE_RANGE } from "./typical-price-range.js";
import { meteredRoutesInline, meteredFromPrice, meteredQuoteSentence, meteredCurl, flatTiersLine } from "./metered-lead.js";
import { seededProgrammaticPaths } from "./programmatic-seeds.js";
import { entityLastmod, entityDegraded } from "./programmatic-pages.js";
import { docsSlugs, DOCS_SITE_ROUTES } from "./docs.js";
import { lightningLlmsLine, LIGHTNING_PAGE_PATH, lightningPageOffered } from "./lightning-pay-copy.js";
import { HUMAN_PRODUCTS } from "./human-checkout.js";
import { MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
import { samplePaths, SAMPLES } from "./sample-reports.js";
import { listPublicReports } from "./human-checkout.js";
import { pageLastmod, dayOf } from "./page-dates.js";

import { REPO_URL } from "./repo-link.js";
import { returningWalletSentence, returningWalletClause } from "./returning-wallet.js";
// The rails beside the x402 chains in the chain list: Tempo (MPP) and
// Lightning, each only while its own switch is on; each links its buyer page.
import { lightningAnyEnabled } from "./lightning-config.js";
import { lightningWires } from "./lightning-pay-copy.js";
import { PAYEE_SCREEN_PATH } from "./payee-screen.js";
import { SPEND_STATEMENT_PATH } from "./spend-statement-names.js";
import { TEMPO_PAGE_PATH, tempoPageOffered } from "./tempo-page.js";
import { ALERTS_PAGE_PATH, alertsPageOffered } from "./alerts-page.js";
import { upstreamKeyLine, upstreamKeyBrief, upstreamKeyAnyTool } from "./upstream-key.js";
import { slowRouteMarker } from "./slow-routes.js";
import { creditsSalesEnabled, creditsConnectorOn, creditsKeyQualifier, noSignupSentence, creditsPayPhrase, creditsPayShort } from "./credits-sales.js";
import { creditsPurchaseAgentSentence } from "./credits-purchase-copy.js";
import { packCoverageLines } from "./credits-coverage.js";
import { paysThirdParty } from "./third-party-routes.js";
import { callPriceLabel } from "./quoted-from.js";
import { frontDoorMarkdown, AGENTS_MD_PATH, LATE_SETTLE_EXCEPTION, UNCONFIRMED_RECEIPT_EXCEPTION } from "./front-door.js";
import { connectorPayShort, connectorWires } from "./connector-pay.js";
import { publicIndexChains, PUBLIC_INDEX_ANCHOR } from "./facilitator-public-index.js";
import { BASE_NO_GAS_SHORT } from "./base-no-gas.js";
import { stockDataEnabled, stockQuoteEnabled } from "./tools/stock-provider.js";
import { sanctionsGeoBlockEnabled } from "./sanctioned-regions.js";
import { SUCCESS_ANSWER } from "./chargeable-answer.js";
import { priceOrUnlisted } from "./unlisted-price.js";
import { trialSentence, creditsNoSdkSentence, CREDITS_BUYER_SENTENCE } from "./no-wallet-paths.js";
// A catalog line's price: a route quoted per request lists its floor as "from".
const priceOfLine = callPriceLabel;
// The registration id the registration file publishes (same setting), or null.
/** The llms.txt "finished reports" paragraph, DERIVED from the live catalog
 *  (route + price per slug) and the product tables (card + monitor prices),
 *  so it cannot quote a ladder that has since moved: a hand-written copy sat a
 *  full price change behind the code for four days (2026-08-23..27) on the one
 *  surface every LLM crawler reads. Guarded by scripts/test-price-prose.js. */
export function reportsParagraph(baseUrl, tools) {
  const bySlug = new Map((tools || []).map((t) => [t.slug, t]));
  const item = (slug) => { const t = bySlug.get(slug); return t ? `${t.route} (${t.price})` : null; };
  const list = (...slugs) => slugs.map(item).filter(Boolean).join(", ");
  const groupSlugs = [
    ["Deep research", ["research", "research-pro", "research-max"]],
    ["Company due-diligence dossier", ["dossier", "dossier-max"]],
    ["Ticker pack, three reports in one run", ["ticker-pack"]],
    ["Fund 13F report", ["fund-report", "fund-report-max"]],
    ["SEC filing report", ["filing-report"]],
    ["Domain security audit", ["domain-audit", "domain-audit-pro"]],
    ["FDA recall report", ["recall-report"]],
    ["Federal contractor report", ["contractor-report"]],
    ["Insider flow report", ["insider-report"]],
    ["Market / competitor brief", ["market-brief"]],
    ["Solana token brief", ["token-brief"]],
    ["Token risk", ["token-risk", "token-risk-pro"]],
    ["Professional article, ready to publish", ["linkedin-article"]],
    ["IPO pipeline digest, deterministic", ["ipo-report"]],
  ];
  const groups = groupSlugs.map(([k, slugs]) => [k, list(...slugs)]).filter(([, v]) => v);
  // The agent range covers every product this paragraph lists (the card-sold
  // reports and the deterministic IPO digest), so no listed price falls outside it.
  const agent = groupSlugs.flatMap(([, slugs]) => slugs).map((slug) => bySlug.get(slug)).filter(Boolean)
    .map((t) => Number(String(t.price).replace(/[^0-9.]/g, ""))).filter((n) => Number.isFinite(n) && n > 0);
  const card = Object.values(HUMAN_PRODUCTS).map((p) => p.price / 100);
  const monitor = minOf(Object.values(MONITOR_PRODUCTS).map((m) => m.price / 100));
  const usd = (n) => `$${n.toFixed(2)}`;
  const range = (xs) => (xs.length ? (minOf(xs) === maxOf(xs) ? usd(xs[0]) : `${usd(minOf(xs))} to ${usd(maxOf(xs))}`) : "");
  return `**Finished reports, for agents and people.** Cited, grounded report products with a data appendix - the same endpoint over x402/MPP or by card. An agent pays the tool price per call, ${range(agent)}. ${groups.map(([k, v]) => `${k}: ${v}.`).join(" ")} People buy the same reports by card at ${baseUrl}/reports for ${range(card)}: the card price includes payment processing, so an agent paying per call pays the lower tool price for the same report.${monitorSalesEnabled() ? ` Monitors (${usd(monitor)}/month by card at ${baseUrl}/monitors, or over MPP on Tempo) re-run a report on change and email the diff - domain security, SEC filings, ${MONITOR_PRODUCTS["token-monitor"] ? "Solana token risk, " : ""}fund 13F, FDA recall, insider flow, IPO pipeline.` : ""}`;
}

// Every lastmod is per URL and comes from src/page-dates.js: the newest
// commit touching the page's module, the kit that defines a tool, the date a
// legal page prints, or a report's own generation date. The sitemap used to
// stamp the process boot date on every URL, so each deploy (most days) told
// crawlers the whole site had changed that day, a signal they learn to
// discount. A URL with no truthful date carries no lastmod at all.
const lastmodTag = (d) => (d ? `<lastmod>${d}</lastmod>` : "");
/** An entry whose lastmod comes from its path unless the caller dated it. */
const dated = (baseUrl, u) => ("lastmod" in u ? u : { ...u, lastmod: pageLastmod(u.loc.slice(baseUrl.length)) });
const urlTag = (u) => `  <url><loc>${u.loc}</loc>${lastmodTag(u.lastmod)}<changefreq>weekly</changefreq><priority>${u.priority}</priority></url>`;
/** The newest lastmod among a sitemap's entries, or null when none is dated. */
const newestLastmod = (urls) => urls.reduce((acc, u) => (u.lastmod && (!acc || u.lastmod > acc) ? u.lastmod : acc), null);

// Programmatic SEO landing pages (one per seeded ticker / 13F manager). ONLY
// the curated seeds are advertised: an off-list slug still renders when it
// resolves on EDGAR, but a sitemap that enumerated an open URL space would
// invite crawlers to mint upstream requests forever. The hub pages get a
// higher priority than the entity pages that hang off them. A sample report
// is dated by its fixture and a public report by its publication; a seeded
// entity page by the newest filing it showed when last built (none until it
// is built; the hubs carry none).
const publicReportUrls = (baseUrl) => { try { return listPublicReports().map((r) => ({ loc: `${baseUrl}/reports/public/${r.publicId}`, priority: "0.6", lastmod: dayOf(r.at) })); } catch { return []; } };
const programmaticUrls = (baseUrl) => [
  ...samplePaths().map((p) => ({ loc: `${baseUrl}${p}`, priority: "0.8", lastmod: dayOf(SAMPLES[p.split("/").pop()]?.at) })),
  ...publicReportUrls(baseUrl),
  // A hub is dated by the modules that render it; an entity page by its
  // newest filing once built. A page whose last render was degraded (EDGAR
  // unread, noindex) is left out until a complete build brings it back.
  ...seededProgrammaticPaths().filter((p) => !entityDegraded(p)).map((p) => (p.split("/").length === 3
    ? { loc: `${baseUrl}${p}`, priority: "0.8" }
    : { loc: `${baseUrl}${p}`, priority: "0.6", lastmod: entityLastmod(p) })),
];

export function robotsTxt(baseUrl) {
  // Explicitly welcome AI/agent crawlers and search engines; point them at the
  // machine-readable surfaces. Disallow the wallet-scoped memory endpoints and
  // the token-gated operator dashboard (already 404 without the token - this
  // just keeps well-behaved crawlers from probing the path at all).
  const agents = [
    "GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "Claude-User", "Claude-Web", "anthropic-ai",
    "PerplexityBot", "Perplexity-User", "Google-Extended", "Googlebot", "Bingbot", "Applebot", "Applebot-Extended",
    "CCBot", "Bytespider", "Amazonbot", "cohere-ai", "Meta-ExternalAgent", "DuckDuckBot",
    // Smithery registry scanner (User-Agent SmitheryBot/1.0) - needs to read
    // homepage + /llms.txt for the listing backlink check; never Disallow it.
    "SmitheryBot",
  ];
  // COST, not secrecy, is why the seller-scoped market views are disallowed.
  // `/<chain>?seller=<host>` and `/api/market/<chain>/panel` run a per-wallet
  // on-chain activity scan, and on Base that scan is a PAID CDP SQL query -
  // two of them per distinct wallet. With ~2,300 indexed sellers, one crawler
  // walking the seller roster costs ~4,600 billed queries, and every crawler
  // above is explicitly welcomed. One month's crawler traffic billed tens of
  // thousands of SQL queries, far above what the roster earned; the seller
  // roster is the only surface that multiplies a page view by a paid query.
  //
  // The pages themselves stay indexable - only the seller-SCOPED variants are
  // disallowed, so /base, /solana and /marketplace keep all their SEO value
  // while the parameter that costs money per crawl does not.
  // CRAWL BUDGET, third reason (2026-09-01, read off Search Console): the
  // retired /api/convert/* namespace (~970 routes cut 2026-08-25) was 1,053
  // of the 2,630 not-indexed URLs - Googlebot spent its budget on 4xx API
  // endpoints while 743 real pages sat "Discovered - currently not indexed".
  // Scanners also re-walk the same dead routes daily (38% of telemetry
  // volume). Nothing lives there; nobody loses by being told so.
  const costly = [
    "Disallow: /*?seller=",
    "Disallow: /api/market/",
  ];
  // EVERY GROUP GETS THESE, not only `User-agent: *`. A crawler obeys the one
  // group that names it and no other (RFC 9309), so a rule that lives only in
  // the wildcard group reaches none of the agents named above: each of them
  // read `Allow: /` and nothing else, and the bearer-token receipt pages, the
  // proof-of-work challenge endpoint and the wallet-keyed memory rows were
  // open to every one of them. Two costs, and the second is the measurable
  // one: those paths answer an unpaid crawler 4xx, which is what a search
  // console reports back as a crawl error on a healthy site, and a rule added
  // to stop exactly that (the /api/pow/ line) had no effect on the crawler it
  // was written for. Keep the explicit `Allow: /` in each block: the catalog
  // is FOR these agents, and the welcome is the point of naming them.
  const priv = [
    "Disallow: /api/memory",
    "Disallow: /__operator",
    "Disallow: /r/",
    "Disallow: /m/",
    "Disallow: /monitors/thanks",
    "Disallow: /monitors/manage",
    "Disallow: /credits/thanks",
    "Disallow: /api/r/",
    "Disallow: /api/jobs/",
    "Disallow: /api/m/",
    "Disallow: /api/credits/",
    "Disallow: /api/convert/",
    "Disallow: /api/monitors/",
    "Disallow: /api/buy",
  ];
  // The proof-of-work challenge is the first step of the free path that
  // /agents.md, /llms.txt and every free tool page tell an agent to take
  // (GET /api/pow/challenge?slug=<tool>), so the AI agents named above may
  // fetch it. It answers JSON, not a page, so the search engines, the
  // data-only crawlers (TRAINING_CRAWLERS below) and the unnamed crawler are
  // kept off it.
  const powSearch = ["Disallow: /api/pow/"];
  // PRICED ROUTES ARE NOT PAGES. Every /api/<tool> answers an unpaid crawler
  // 402, which a search console files as a crawl error ("other 4xx") against
  // a healthy site, and a search crawler that walks the catalog spends its
  // budget on hundreds of those instead of the pages. For the search engines
  // the documented machine-readable surfaces stay open through explicit
  // Allow lines and everything else under /api is closed. Allow lines come first for first-match readers; for
  // longest-match readers (Googlebot) an Allow is longer than "/api/" and
  // wins on its own. The seller-scoped index view keeps its own, longer
  // Disallow so it never ties with the "/api/index" Allow.
  const catalog = [
    "Allow: /api/pricing",
    "Allow: /api/find",
    "Allow: /api/route",
    "Allow: /api/index",
    "Allow: /api/stats",
    "Allow: /api/status",
    "Allow: /api/reliability",
    "Allow: /api/scorecard",
    "Allow: /api/leaderboard",
    "Allow: /api/cacheable",
    "Allow: /api/cache-stats",
    "Allow: /api/rails",
    "Allow: /api/revenue",
    "Allow: /api/calls",
    "Allow: /api/mpp-index",
    "Allow: /api/mpp-leaderboard",
    "Allow: /api/solana-leaderboard",
    "Allow: /api/x402-economy",
    "Allow: /api/x402-stats",
    "Allow: /api/skill-packs.json",
    "Allow: /api/refunds",
    "Allow: /api/gateway-status",
    "Allow: /api/wishes",
  ];
  // The seller-scoped index view needs its own Disallow in EVERY group now
  // that "/api/index" is an Allow of the same length as "/*?seller=": on a
  // tie the least restrictive rule wins, so without these two lines the
  // costly view would open up again.
  const sellerScoped = [
    "Disallow: /api/index?seller=",
    "Disallow: /api/index?*seller=",
  ];
  // CRAWL TRAPS: one URL per tool that renders the same page. The playground
  // with a preselected tool (/playground?slug=<tool>) is the whole playground,
  // catalog included, once per tool: hundreds of copies of one large page
  // whose canonical is /playground. The bare /playground stays open.
  // A search result (/search?q=<anything>) is not closed here: it answers
  // noindex (meta and header), and a crawler has to fetch it to read that.
  const traps = ["Disallow: /playground?"];
  // ENDPOINTS ONLY A PAGE'S OWN SCRIPTS CALL (2026-12-31, read off the edge
  // logs: one crawler spent 176 of its 505 daily fetches on the first). Both
  // serve the analytics consent decision, never a page or a document:
  //   /api/consent-region  one bit for the visitor's own request, never cached
  //                        (assets/js/analytics-consent.js);
  //   /e/                  the page counter's library, its config and its
  //                        event intake (the first-party proxy in server.js).
  // No page content waits on either. A renderer kept off the first is treated
  // as a visitor whose region is unknown and is asked first, so its rendered
  // page gains the consent bar and loads no counter; the bar is marked
  // data-nosnippet so a search engine quotes none of it. In every group: the
  // AI crawlers are not under the /api/ close below.
  const pageScripts = ["Disallow: /api/consent-region", "Disallow: /e/"];
  const priced = ["Disallow: /api/"];
  // Only the search engines and the unnamed crawler get the /api close: a
  // search index has no use for a 402 body, and that is where the crawl
  // errors are filed. The AI agents named above keep reading per-route
  // quotes as before; a paying client never consults this file.
  const SEARCH_ENGINES = new Set(["Googlebot", "Bingbot", "Applebot", "DuckDuckBot"]);
  // The crawlers that only gather data: no agent acting for a user fetches
  // under these names. They keep every page and quote, but not the
  // proof-of-work challenge, which is a step an agent takes to call a tool.
  // The other AI names keep the challenge though some also gather training
  // data: GPTBot and ClaudeBot are names /agents.md's readers may fetch under
  // (scripts/test-robots-policy.js holds every /api/pow/ path it names open to
  // them), and Google-Extended, Applebot-Extended and anthropic-ai are
  // training-use tokens that make no fetch of their own, so a Disallow there
  // would refuse nothing.
  const TRAINING_CRAWLERS = new Set(["CCBot", "Bytespider", "cohere-ai", "Meta-ExternalAgent"]);
  const rules = [...catalog, ...priv, ...costly, ...sellerScoped, ...traps, ...pageScripts].join("\n");
  const trainingRules = [...catalog, ...priv, ...powSearch, ...costly, ...sellerScoped, ...traps, ...pageScripts].join("\n");
  const searchRules = [...catalog, ...priv, ...powSearch, ...costly, ...sellerScoped, ...traps, ...pageScripts, ...priced].join("\n");
  // The owner's choice (2026-12-27): search, AI answers and AI training may all
  // use our public pages. In every group, because a crawler reads only its own.
  const signal = "Content-Signal: search=yes, ai-input=yes, ai-train=yes";
  const blocks = agents.map((a) => `User-agent: ${a}\nAllow: /\n${signal}\n${SEARCH_ENGINES.has(a) ? searchRules : TRAINING_CRAWLERS.has(a) ? trainingRules : rules}`).join("\n\n");
  return `${blocks}

User-agent: *
Allow: /
${signal}
${searchRules}

# Content-Signal speaks for what we publish as our own. Material from other sources shown on these pages keeps its owners' terms: ${baseUrl}/terms

# Machine-readable catalogs for agents: ${baseUrl}/agents.md , ${baseUrl}/SKILL.md , ${baseUrl}/llms.txt , ${baseUrl}/openapi.json , ${baseUrl}/api/pricing , ${baseUrl}/api/cacheable , ${baseUrl}/.well-known/x402 , ${a2aEnabled() ? `${baseUrl}/.well-known/agent-card.json , ` : ""}${baseUrl}/.well-known/agent-registration.json , ${baseUrl}/api/reliability , ${baseUrl}/api/find?q={task} , ${baseUrl}/api/route , ${baseUrl}/api/leaderboard
# Crawling this catalog: every route and price is in ${baseUrl}/.well-known/x402 , ${baseUrl}/openapi.json and ${baseUrl}/api/pricing ; read those rather than each priced route. Crawl policy, including the hourly budget on unpaid price checks: ${baseUrl}/crawler
Sitemap: ${baseUrl}/sitemap.xml
Sitemap: ${baseUrl}/sitemapindex.xml
`;
}

// ONE list of pages feeds both /sitemap.xml and sitemap-pages.xml (they were
// two hand lists that drifted: /proof and the machine-readable documents sat
// in one only). The machine documents are listed in both, from one list.
export function sitemapXml(baseUrl, catalog) {
  const entries = [...pageUrls(baseUrl, catalog), ...learnIntegrationUrls(baseUrl), ...programmaticUrls(baseUrl), ...guideUrls(baseUrl), ...skillUrls(baseUrl), ...categoryUrls(baseUrl, catalog), ...toolUrls(baseUrl, catalog)]
    .map((u) => urlTag(dated(baseUrl, u)))
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>
`;
}

// Sitemap index - splits the single sitemap into sub-sitemaps so crawlers
// don't have to parse 1,400+ URLs in one file. /sitemap.xml stays as the
// monolith for backwards compat; /sitemapindex.xml points to the splits.
function subSitemap(baseUrl, urls) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => urlTag(dated(baseUrl, u))).join("\n")}\n</urlset>`;
}
/** One /tools/category/<key> page per category the live catalog uses. A
 *  category page is assembled from the catalog and carries no lastmod. */
function categoryUrls(baseUrl, catalog) {
  const used = new Set(toolList(catalog).map((t) => t.category));
  return Object.keys(CATEGORIES).filter((k) => used.has(k) && k !== "convert").map((k) => ({ loc: `${baseUrl}/tools/category/${k}`, priority: "0.7", lastmod: null }));
}
export function sitemapCategories(baseUrl, catalog) {
  return subSitemap(baseUrl, categoryUrls(baseUrl, catalog));
}
const guideUrls = (baseUrl) => !bundledDocsShown() ? [] : [{ loc: `${baseUrl}/guides`, priority: "0.8" }, ...guideSlugs().map((s) => ({ loc: `${baseUrl}/guides/${s}`, priority: "0.8" }))];
const skillUrls = (baseUrl) => [{ loc: `${baseUrl}/skills`, priority: "0.8" }, ...skillSlugs().map((s) => ({ loc: `${baseUrl}/skills/${s}`, priority: "0.8" }))];
// A skill pack's /tools/skill-<pack> page is canonical to /skills/<pack>
// (listed with the skills), so it takes no sitemap slot of its own: a sitemap
// lists only URLs whose canonical is themselves.
// A tier variant's page is canonical to its base tier's page
// (src/tier-canonical.js) and takes no slot either.
const toolUrls = (baseUrl, catalog) => {
  const tools = toolList(catalog);
  const live = new Set(tools.map((t) => t.slug));
  return tools.filter((t) => !skillPackOfToolSlug(t.slug) && !tierBaseOf(t.slug, live)).map((t) => ({ loc: `${baseUrl}/tools/${t.slug}`, priority: "0.8" }));
};
/** The index dates each child sitemap by the newest entry inside it (the
 *  same lists the children serve), and leaves it undated when none is. */
export function sitemapIndex(baseUrl, catalog = {}) {
  const subs = [
    ["sitemap-pages.xml", pageUrls(baseUrl, catalog)],
    ["sitemap-reports.xml", programmaticUrls(baseUrl)],
    ["sitemap-tools.xml", toolUrls(baseUrl, catalog)],
    ["sitemap-categories.xml", categoryUrls(baseUrl, catalog)],
    ["sitemap-guides.xml", guideUrls(baseUrl)],
    ["sitemap-skills.xml", skillUrls(baseUrl)],
    ["sitemap-learn.xml", learnIntegrationUrls(baseUrl)],
  ];
  const entries = subs.map(([s, urls]) => `  <sitemap><loc>${baseUrl}/${s}</loc>${lastmodTag(newestLastmod(urls.map((u) => dated(baseUrl, u))))}</sitemap>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</sitemapindex>`;
}
function pageUrls(baseUrl, catalog) {
  const thinChains = new Set(thinChainKeys());
  return [
    { loc: `${baseUrl}/`, priority: "1.0" },
    { loc: `${baseUrl}/tools`, priority: "0.9" },
    { loc: `${baseUrl}/reports`, priority: "0.9" },
    { loc: `${baseUrl}/monitors`, priority: "0.8" },
    // A closed product takes no crawl slot: listed only while packs are on sale.
    ...(creditsSalesEnabled() ? [{ loc: `${baseUrl}/credits`, priority: "0.8" }] : []),
    { loc: `${baseUrl}/start`, priority: "0.9" },
    { loc: `${baseUrl}/recipes`, priority: "0.8" },
    { loc: `${baseUrl}/quickstart`, priority: "0.9" },
    { loc: `${baseUrl}/what-is-x402`, priority: "0.9" },
    { loc: `${baseUrl}/what-is-mpp`, priority: "0.9" },
    { loc: `${baseUrl}/how-to-pay`, priority: "0.9" },
    // Listed only while a Lightning wire is on (src/lightning-page.js); off, the page is not served.
    ...(lightningPageOffered() ? [{ loc: `${baseUrl}${LIGHTNING_PAGE_PATH}`, priority: "0.7" }] : []),
    // Listed only while the request board is on (src/request-board-switch.js); off, the page is not served.
    ...(requestBoardOn() ? [{ loc: `${baseUrl}${BOARD_PAGE_PATH}`, priority: "0.7" }] : []),
    { loc: `${baseUrl}/speech`, priority: "0.8" },
    { loc: `${baseUrl}/weather`, priority: "0.9" },
    { loc: `${baseUrl}/memory`, priority: "0.8" },
    // Listed only while the MPP tempo method is on (src/tempo-page.js); off, the page is not served.
    ...(tempoPageOffered() ? [{ loc: `${baseUrl}${TEMPO_PAGE_PATH}`, priority: "0.7" }] : []),
    // Listed while an alert tool is listed (src/alerts-page.js).
    ...(alertsPageOffered(catalog) ? [{ loc: `${baseUrl}${ALERTS_PAGE_PATH}`, priority: "0.7" }] : []),
    { loc: `${baseUrl}/agentic-finance`, priority: "0.9" },
    { loc: `${baseUrl}/x402-test`, priority: "0.7" },
    // The free tool pages (src/free-tool-pages.js): listed while each tool is on the free tier.
    ...freeToolPaths(catalog).map((p) => ({ loc: `${baseUrl}${p}`, priority: "0.7" })),
    { loc: `${baseUrl}/ai-chat`, priority: "0.9" },
    { loc: `${baseUrl}/images-and-video`, priority: "0.9" },
    { loc: `${baseUrl}/markets`, priority: "0.9" },
    ...(catalog && catalog["POST /api/decide"] ? [{ loc: `${baseUrl}/decide`, priority: "0.9" }] : []),
    { loc: `${baseUrl}/security`, priority: "0.7" },
    { loc: `${baseUrl}/listed`, priority: "0.4" },
    { loc: `${baseUrl}/accessibility`, priority: "0.4" },
    { loc: `${baseUrl}/wholesale`, priority: "0.6" },
    { loc: `${baseUrl}/trust`, priority: "0.6" },
    // The receipt log's page, only while RECEIPT_LOG is on (src/receipt-log-switch.js).
    ...(receiptLogListed(receiptsServed()) ? [{ loc: `${baseUrl}${RECEIPT_LOG_PAGE_PATH}`, priority: "0.5" }] : []),
    { loc: `${baseUrl}/crawler`, priority: "0.5" },
    { loc: `${baseUrl}/company`, priority: "0.7" },
    { loc: `${baseUrl}/refunds`, priority: "0.5" },
    { loc: `${baseUrl}/support`, priority: "0.5" },
    // Not /search: an internal search box adds nothing to an index, and a
    // result URL (?q=) is noindex.
    { loc: `${baseUrl}/press`, priority: "0.5" },
    { loc: `${baseUrl}/scorecard`, priority: "0.7" },
    { loc: `${baseUrl}/glossary`, priority: "0.8" },
    { loc: `${baseUrl}/101`, priority: "0.9" },
    { loc: `${baseUrl}/pricing`, priority: "0.8" },
    { loc: `${baseUrl}/integrations`, priority: "0.8" },
    { loc: `${baseUrl}/faq`, priority: "0.8" },
    // Unified marketplace surface (the old /index and /marketplaces 301 here).
    { loc: `${baseUrl}/marketplace`, priority: "0.9" },
    { loc: `${baseUrl}/mpp-marketplace`, priority: "0.9" },
    { loc: `${baseUrl}${X402_STATS_PATH}`, priority: "0.7" },
    // Third-party tool index. Listed at a lower priority than our own catalog
    // on purpose: it is other people's endpoints reproduced with their own
    // descriptions, so it should never outrank the tools we actually operate.
    { loc: `${baseUrl}/marketplace/tools`, priority: "0.6" },
    { loc: `${baseUrl}/sell`, priority: "0.8" },
    { loc: `${baseUrl}/sell/status-words`, priority: "0.5" },
    { loc: `${baseUrl}/leaderboard`, priority: "0.8" },
    { loc: `${baseUrl}/docs`, priority: "0.8" },
    // Every x402 marketplace page (one per CHAIN_PAGES entry) that is its own
    // canonical: a thin chain page names /marketplace and takes no slot.
    ...Object.keys(CHAIN_PAGES).filter((key) => !thinChains.has(key)).map((key) => ({ loc: `${baseUrl}/${key}`, priority: "0.8" })),
    { loc: `${baseUrl}/revenue`, priority: "0.6" },
    ...(isHostedService(baseUrl) ? [{ loc: `${baseUrl}/changelog`, priority: "0.7" }, { loc: `${baseUrl}/changelog/archive`, priority: "0.4" }] : []),
    { loc: `${baseUrl}/tollbooth`, priority: "0.7" },
    { loc: `${baseUrl}/playground`, priority: "0.8" },
    { loc: `${baseUrl}/sdk-playground`, priority: "0.7" },
    ...(isHostedService(baseUrl) ? [{ loc: `${baseUrl}/blog`, priority: "0.8" }] : []),
    { loc: `${baseUrl}/contribute`, priority: "0.7" },
    { loc: `${baseUrl}/workflows`, priority: "0.8" },
    { loc: `${baseUrl}/status`, priority: "0.7" },
    { loc: `${baseUrl}/docs/api/explorer`, priority: "0.8" },
    { loc: `${baseUrl}/docs/adapters`, priority: "0.8" },
    { loc: `${baseUrl}/docs/scripts`, priority: "0.8" },
    { loc: `${baseUrl}/docs/webhooks`, priority: "0.7" },
    ...(isHostedService(baseUrl) ? blogPosts() : []).map((p) => ({ loc: `${baseUrl}/blog/${p.slug}`, priority: "0.7" })),
    { loc: `${baseUrl}/proof`, priority: "0.7" },
    ...machineUrls(baseUrl),
    { loc: `${baseUrl}/pay-per-call-api`, priority: "0.9" },
    { loc: `${baseUrl}/paid-mcp-tools`, priority: "0.9" },
    { loc: `${baseUrl}/compare`, priority: "0.8" },
    { loc: `${baseUrl}/insider-trades-api`, priority: "0.8" },
    { loc: `${baseUrl}/crypto-history-stats-api`, priority: "0.8" },
    { loc: `${baseUrl}/sec-filings-and-crypto-stats-for-claude`, priority: "0.8" },
    ...docsUrls(baseUrl),
    { loc: `${baseUrl}/privacy`, priority: "0.4" },
    { loc: `${baseUrl}/terms`, priority: "0.4" },
    ...(isHostedService(baseUrl) ? [{ loc: `${baseUrl}/transparency`, priority: "0.4" }] : []),
  ];
}
/** The machine-readable documents an agent or indexer reads first. */
function machineUrls(baseUrl) {
  return [
    { loc: `${baseUrl}/llms.txt`, priority: "0.8" },
    { loc: `${baseUrl}${AGENTS_MD_PATH}`, priority: "0.8" },
    { loc: `${baseUrl}/SKILL.md`, priority: "0.8" },
    { loc: `${baseUrl}/tools.md`, priority: "0.7" },
    { loc: `${baseUrl}/openapi.json`, priority: "0.7" },
    { loc: `${baseUrl}/api/pricing`, priority: "0.7" },
    // A worked query, not the bare endpoint: without ?q= it answers an empty list.
    { loc: `${baseUrl}/api/find?q=search+the+web`, priority: "0.7" },
    { loc: `${baseUrl}/.well-known/x402`, priority: "0.7" },
    { loc: `${baseUrl}/api/reliability`, priority: "0.6" },
    { loc: `${baseUrl}/api/stats`, priority: "0.6" },
    { loc: `${baseUrl}/api/index`, priority: "0.6" },
    { loc: `${baseUrl}/api/route?q=ocr+image`, priority: "0.7" },
    { loc: `${baseUrl}/api/leaderboard`, priority: "0.7" },
    { loc: `${baseUrl}/api/cacheable`, priority: "0.6" },
    { loc: `${baseUrl}/api/cache-stats`, priority: "0.5" },
  ];
}
/** Every /docs/<Page> rendered from the wiki that is its own canonical (the
 *  home page is /docs and a page with a site route redirects there), plus
 *  the generated API reference. */
function docsUrls(baseUrl) {
  return [
    ...docsSlugs().filter((slug) => slug !== "Home" && !Object.hasOwn(DOCS_SITE_ROUTES, slug)).sort().map((slug) => ({ loc: `${baseUrl}/docs/${slug}`, priority: "0.7" })),
    { loc: `${baseUrl}/docs/api`, priority: "0.7" },
  ];
}
export function sitemapPages(baseUrl, catalog) {
  return subSitemap(baseUrl, pageUrls(baseUrl, catalog));
}
export function sitemapTools(baseUrl, catalog) {
  return subSitemap(baseUrl, toolUrls(baseUrl, catalog));
}
export function sitemapReports(baseUrl) {
  return subSitemap(baseUrl, programmaticUrls(baseUrl));
}
export function sitemapGuides(baseUrl) {
  return subSitemap(baseUrl, guideUrls(baseUrl));
}
// /learn explainers and the per-package /integrations pages. One list feeds
// both this sub-sitemap and the /sitemap.xml monolith (which is what
// scripts/indexnow-submit.js reads), so the two cannot drift.
export function learnIntegrationUrls(baseUrl) {
  return [
    { loc: `${baseUrl}/learn`, priority: "0.8" },
    ...learnSlugs().map((s) => ({ loc: `${baseUrl}/learn/${s}`, priority: "0.8" })),
    ...integrationSlugs().map((s) => ({ loc: `${baseUrl}/integrations/${s}`, priority: "0.7" })),
    ...listedPlatformIntegrations().map((p) => ({ loc: `${baseUrl}/integrations/${p.slug}`, priority: "0.7" })),
    // The AWS Marketplace setup guide, only while the public listing is named (src/aws-presence.js).
    ...(awsPresence() ? [{ loc: `${baseUrl}${awsPresence().guidePath}`, priority: "0.7" }] : []),
  ];
}
export function sitemapLearn(baseUrl) {
  return subSitemap(baseUrl, learnIntegrationUrls(baseUrl));
}
export function sitemapSkills(baseUrl) {
  return subSitemap(baseUrl, skillUrls(baseUrl));
}

// Trims a tier dollar amount to the shortest exact representation (2 decimals
// when that's exact, else 3) so $0.01/$0.005/$3.30/$3.00 all read naturally.
const fmtExecTierUsd = (n) => {
  const s3 = n.toFixed(3);
  return s3.endsWith("0") ? n.toFixed(2) : s3;
};

import { decideConfig as _decideConfig } from "./decide/config.js";
const decidePrices = () => _decideConfig().prices;
const decideRoutingFeePct = () => _decideConfig().resaleMarginPct;
const decideCreditHours = () => _decideConfig().credit.ttlHours;

/** The Circle Gateway batched option, as one paragraph for /llms-full.txt
 *  (or, with `short`, the few sentences /llms.txt keeps), from the live offer
 *  (src/gateway-nanopayments.js); empty while it is off. */
function gatewayNanopaymentsLine({ short = false } = {}) {
  const gw = gatewayOfferPublic();
  if (!gw) return "";
  const nets = Object.keys(gw.networks);
  const chains = Object.entries(CHAIN_PAGES).filter(([, c]) => nets.includes(c.caip2)).map(([, c]) => c.chainName);
  // The validity window each network's accept carries, read from the offer
  // (Gateway's minValiditySeconds plus our buffer), never typed here.
  const windows = [...new Set(Object.values(gw.networks).map((n) => Number(n.maxTimeoutSeconds)).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  const windowWords = windows.length ? ` and a \`maxTimeoutSeconds\` of ${windows.join(" or ")} seconds` : "";
  if (short) return `**Batched option, no gas per call (Circle Gateway nanopayments).** On ${chains.join(" and ")} the 402 also carries a second \`exact\` accept whose \`extra.name\` is \`${gw.kind}\`: after a USDC deposit into Circle Gateway (an on-chain transfer the buyer makes and pays gas for), each call is a signature against that balance, with no gas for the call.`;
  return ` **Batched option, no gas per call (Circle Gateway nanopayments).** On ${chains.join(" and ")} the same 402 also carries a second \`exact\` accept whose \`extra.name\` is \`${gw.kind}\` (with \`extra.verifyingContract\`${windowWords}): after a USDC deposit into Circle Gateway (an on-chain transfer the buyer makes and pays gas for), the buyer for each call signs the same EIP-3009 authorization under that domain against that balance and pays no gas for the call; Gateway verifies it and settles it off chain in batches. Same price, same payTo; a client that ignores \`extra.name\` keeps paying the plain accept, which stays first in \`accepts\`; agent402-client 0.8.20+ pays the batched one when constructed with \`{ gateway: { signer } }\`. Identity-bound routes and routes with a lasting effect (such as memory writes, attest and the route-execute tiers) offer the plain accept only. Machine-readable: \`/api/pricing\` (\`payment.acceptKinds\`, \`payment.gatewayNanopayments\`) and \`/.well-known/x402\`.`;
}

/** The x402 payment-channel option (batch-settlement), as one paragraph for
 *  /llms-full.txt (or, with `short`, the sentences /llms.txt keeps), from the
 *  live offer (src/batch-settlement.js); empty while off. */
function paymentChannelsLine({ short = false } = {}) {
  const ch = batchOfferPublic();
  if (!ch) return "";
  const chains = Object.entries(CHAIN_PAGES).filter(([, c]) => ch.networks.includes(c.caip2)).map(([, c]) => c.chainName);
  const hours = Math.round(ch.idleRefundSeconds / 3600);
  const idle = hours >= 1 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${ch.idleRefundSeconds} seconds`;
  if (short) return `**Payment channels, one deposit for many calls (x402 \`batch-settlement\`).** On ${chains.join(" and ") || ch.networks.join(", ")} the 402 also carries a \`batch-settlement\` accept: one USDC deposit, then a signed cumulative voucher per call, charged to the channel only on ${SUCCESS_ANSWER}; an idle channel's unused deposit is refunded after ${idle}.`;
  return ` **Payment channels, one deposit for many calls (x402 \`batch-settlement\`).** On ${chains.join(" and ") || ch.networks.join(", ")} the 402 also carries a \`batch-settlement\` accept, last in \`accepts\`: the first call deposits USDC into the channel escrow, and each later call carries one signed cumulative voucher, with no transaction per call. Vouchers are claimed on chain in batches; an x402 channel call is charged to the channel only on ${SUCCESS_ANSWER}, and a channel idle for ${idle} gets its unused deposit refunded. Identity-bound routes, routes with a lasting effect and the long-running reports offer the other accepts only. Machine-readable: \`/api/pricing\` (\`payment.acceptKinds\`, \`payment.paymentChannels\`) and \`/api/rails\`.`;
}

/** MPP session payments (src/mpp-sessions.js), as one paragraph for
 *  /llms-full.txt (or, with `short`, the sentences /llms.txt keeps, with the
 *  guide's link), from the live offer; empty while off or withheld. */
function mppSessionsLine(baseUrl, { short = false } = {}) {
  const s = mppSessionOfferPublic();
  if (!s) return "";
  if (short) return `**MPP sessions, one deposit for many calls (\`tempo\` \`session\`).** On the tools that take them, one deposit in ${s.currencies.join(" or ")} on Tempo opens a channel and each later call sends a signed voucher, counted only on ${SUCCESS_ANSWER}. How: /guides/${MPP_SESSIONS_GUIDE_SLUG}; totals: \`GET ${s.statement}\`.`;
  return ` **MPP sessions, one deposit for many calls (\`tempo\` \`session\`).** On the tools that take them, the 402 also carries a \`tempo\` \`session\` challenge, last in \`WWW-Authenticate\`: the first call opens a payment channel on Tempo with a deposit in ${s.currencies.join(" or ")} (the challenge suggests one), and each later call sends a signed voucher instead of a transaction. A call is counted against the channel only on ${SUCCESS_ANSWER}; an error answer gives its amount back to the channel. This server collects what was spent on chain in aggregate, and a close returns the rest of the deposit. A stock MPP session client (\`mppx\`) pays it as is. Totals for a channel: \`GET ${baseUrl}${s.statement}\`. Not offered on wallet-identity routes, metered and model-backed routes, or routes that buy from an outside seller; where a session cannot carry a call, the 402 still lists every other way to pay.`;
}

/** Signed offers (src/offer-signing.js), as one paragraph for /llms-full.txt
 *  (or, with `short`, the sentences /llms.txt keeps); empty while no 402
 *  carries one. */
function signedOffersLine(baseUrl, { short = false } = {}) {
  if (!offersServed()) return "";
  const pq = offerPostQuantumOn();
  if (short) return `**Signed offers.** A JSON 402 on a direct route that carries \`PAYMENT-REQUIRED\` also carries \`${OFFER_BODY_FIELD}\`, a JWS (Ed25519) over its quote${pq ? `, and \`${OFFER_PQ_BODY_FIELD}\`, a second (ML-DSA-65) signature over the same record` : ""}. Keys: \`${OFFER_JWKS_PATH}\`; free check: \`POST ${OFFER_VERIFY_PATH}\`.`;
  const pqText = pq ? ` The body also carries \`${OFFER_PQ_BODY_FIELD}\`: a second signature (ML-DSA-65, a detached JWS over the same record) whose keys are the JWK Set's \`postQuantum\` member; send it as \`postQuantumSignature\` and the check answers it as \`postQuantum\`.` : "";
  return ` **Signed offers.** A JSON 402 on a direct route that carries \`PAYMENT-REQUIRED\` also carries \`${OFFER_BODY_FIELD}\` in its JSON body: a compact JWS (Ed25519) over the resource, the method, an expiry and one digest per accept (its scheme, network, asset, payTo and amount) with its payment window, so the quote can be checked before paying and shown to someone else afterwards. Keys: \`${baseUrl}${OFFER_JWKS_PATH}\` (a JWK Set) and \`${baseUrl}${OFFER_DID_PATH}\` (did:web). Free check: \`POST ${baseUrl}${OFFER_VERIFY_PATH}\` with \`{ offer, paymentRequired }\`.${pqText}`;
}

/** The full llms text: every section, the skill packs and every tool category.
 *  /llms-full.txt is this plus the learn summaries and the catalog lines. */
/** Identity-bound routes, read from the same flag the gates and tool pages read
 *  (isIdentityBoundRoute, stamped on each def at catalog build), never typed. */
function identityBoundListOf(catalog) {
  const identityBoundDefs = Object.values(catalog || {}).filter((d) => d && d.identityBound);
  return [
    ...(identityBoundDefs.some((d) => d.category === "memory") ? ["memory"] : []),
    ...[...new Set(identityBoundDefs.filter((d) => d.category !== "memory").map((d) => d.slug))].sort(),
  ].join(", ");
}

/** The per-chain price floors as prose ("on Robinhood Chain every call costs
 *  at least $0.006, the floor its 402 quotes"), read from the same map the
 *  accepts builder floors through (src/network-floors.js); empty when no
 *  chain has one. Stated once, in the x402 paragraph; the chain list stays
 *  chain: asset (CAIP-2) only. */
export function floorClause(floors = networkPriceFloors()) {
  return [...floors.entries()]
    .map(([caip2, micro]) => `on ${RAILS.find((r) => r.caip2 === caip2)?.name || caip2} every call costs at least $${micro / 1e6}, the floor its 402 quotes`)
    .join("; ");
}

// One line under the chain list: the floors and premiums a 402 quotes, derived
// from the same maps the 402 reads. The bullets above stay chain: asset (CAIP-2).
function chainClauses() {
  const floor = floorClause(), premium = premiumClause();
  if (!floor && !premium) return "";
  const fields = [premium && "the premium under \`payment.premiumUsdByNetwork\`", floor && "the floor under \`payment.minPriceUsdByNetwork\`"].filter(Boolean).join(" and ");
  return `\nPrices by chain: ${[floor, premium].filter(Boolean).join("; ")}. /api/pricing lists ${fields}.\n`;
}

// The capability list the summary leads with: the featured tools
// (src/front-door-copy.js FEATURED_TOOLS: the weather, a live page, live market data, a
// barcode, an image, a voice clip, a thumbnail and a seller check), then the
// rest of the catalog. Each route is read from the catalog and a tool it does
// not list is left out; a model-backed tool says so. While the lead offers
// card (`cards`: credits on sale), a tool credits cannot pay (one that buys
// from an outside seller with our wallet, src/third-party-routes.js) is not
// featured right after it.
export function leadCapabilities(catalog, { cards = creditsSalesEnabled() } = {}) {
  const routes = new Map();
  for (const [key, def] of Object.entries(catalog || {})) if (def && typeof def.slug === "string" && !routes.has(def.slug) && !(cards && paysThirdParty(def))) routes.set(def.slug, { path: key.split(" ")[1], modelBacked: def.modelBacked === true });
  const parts = FEATURED_TOOLS.map(([label, slugs]) => [label, slugs.filter((s) => routes.has(s))]).filter(([, slugs]) => slugs.length)
    .map(([label, slugs]) => `${label} (${slugs.map((s) => `\`${routes.get(s).path}\``).join(", ")}${slugs.some((s) => routes.get(s).modelBacked) ? ", model-backed" : ""})`);
  const rest = "the rest via `/api/find`: deterministic utilities, metered model tiers and report products (model-backed)";
  if (!parts.length) return `${rest.charAt(0).toUpperCase()}${rest.slice(1)}.`;
  return `**Start with** ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]}. Then ${rest}.`;
}

/** The Buy USDC line (one paragraph), or "" while the Onramp link route is off (src/onramp-offer.js). */
function buyUsdcLlmsLine(baseUrl, { short = false } = {}) {
  if (!onrampOffered()) return "";
  const how = `\`POST ${ONRAMP_SESSION_PATH}\` with \`{"address", "network": "base"|"solana"}\` answers a challenge message for that address (401); sign it with that wallet (EIP-191 on base, Ed25519 on solana) and POST \`{"address", "network", "message", "signature"}\` within ${BUY_USDC_EXPIRES_SECONDS / 60} minutes, and the answer is a link to Coinbase's own page to buy USDC for that wallet, to fund it for the rails it already pays on. A link is made only for a wallet that signs for it, and each challenge works once`;
  // The short index keeps the line and the guide; the request is in /llms-full.txt and /openapi.json.
  if (short) return `${BUY_USDC_LINE.replace(/\.$/, "")}: ${BUY_USDC_GUIDE_PATH}`;
  return `**${BUY_USDC_LINE}** ${how}. A person opens it in a browser; it works once and expires in ${BUY_USDC_EXPIRES_SECONDS / 60} minutes, so ask for one only when someone will use it. A payment refused because the wallet holds too little on Base or Solana carries the same request for that wallet in \`nextStep.buyUsdc\`. ${BUY_USDC_TERMS} Agent402 never receives the money and keeps no record of the address. Guide: ${baseUrl}${BUY_USDC_GUIDE_PATH}.`;
}

/** The AWS bill line (one paragraph), or "" while no public listing is named (src/aws-presence.js). */
function awsBillLine(baseUrl) {
  const aws = awsPresence();
  return aws ? `**${AWS_BILL_HEADING}.** ${awsBillSentence(`${baseUrl}${aws.guidePath}`)}` : "";
}

function llmsFullBody(baseUrl, catalog) {
  const identityBoundList = identityBoundListOf(catalog);
  // Route prices in this text are READ FROM THE CATALOG at render time. They
  // used to be typed by hand and eleven of thirty-eight were stale after two
  // repricings (found 2026-09-10); a price beside a route in llms.txt is a
  // quote an agent will act on. Unknown slug -> a phrase that reads in a price's
  // place (src/unlisted-price.js), never a number.
  const hasSlug = (slug) => Object.values(catalog || {}).some((d) => d && d.slug === slug);
  const priceOfSlug = (slug) => {
    const def = Object.values(catalog || {}).find((d) => d && d.slug === slug);
    return priceOrUnlisted(def);
  };
  const tools = toolList(catalog);
  // MPP start-here list, derived from src/mpp-flagship.js with catalog prices.
  const mppStartHereBlock = mppFlagshipLlmsBlock(catalog);
  const powCount = tools.filter(isComputePayable).length;
  // Derived from EXEC_TIERS, not hand-typed - a hardcoded list here is exactly
  // how the $3.30 route-execute-pro tier (added 2026-08-04) went missing from
  // this summary for weeks: a new tier landed in route-execute.js and nobody
  // remembered to touch this unrelated prose file too. Deriving it means a
  // future 5th tier can't repeat the same silent omission.
  const execTierSentence = EXEC_TIERS.map((t, i) => {
    // Real route path, same derivation as buildRouteExecuteTool() itself
    // (route-execute.js): "route-execute-plus" -> suffix "-plus" ->
    // /api/route/execute-plus, never /api/route/route-execute-plus.
    const routeSuffix = t.slug.replace("route-execute", "");
    return i === 0
      ? `$${fmtExecTierUsd(t.execPriceUsd)} covers tools <= $${fmtExecTierUsd(t.underlyingMaxUsd)}`
      : `\`/api/route/execute${routeSuffix}\` at $${fmtExecTierUsd(t.execPriceUsd)} covers <= $${fmtExecTierUsd(t.underlyingMaxUsd)}`;
  }).join(", ");

  // The llms.txt spec (llmstxt.org) wants: an H1, one summary blockquote, then
  // free-form "info" prose (NO headings), then H2 sections whose bodies are
  // lists of `[name](url): notes` markdown links. So all narrative lives in the
  // info block (bold leads, not headings), and every `##` section below is a
  // pure link list. Per-category tool sections list each tool as a link;
  // oversized generated families collapse to one summary link.
  const toolSections = Object.entries(CATEGORIES)
    .map(([key, { label }]) => {
      const inCat = tools.filter((t) => t.category === key);
      if (!inCat.length) return "";
      // Large categories drop the DESCRIPTIONS, not the tools. Collapsing them
      // to a single summary link made 165 endpoints unfindable by name in the
      // agent-readable catalog - including tools added specifically to be
      // discoverable. Name, link and price per line keeps every endpoint
      // listed at roughly a tenth of the bytes; the pointer below still leads
      // to the full schemas.
      if (inCat.length > 40) {
        const compact = inCat.map((t) => `- [${t.name}](${baseUrl}/tools/${t.slug}): ${priceOfLine(t)}/call${slowRouteMarker(t)}`).join("\n");
        return `## Tools - ${label}\n\n${compact}\n\n- [Full input schemas for all ${inCat.length} ${label} endpoints](${baseUrl}/api/pricing)`;
      }
      const items = inCat.map(
        (t) => `- [${t.name}](${baseUrl}/tools/${t.slug}): ${priceOfLine(t)}/call${slowRouteMarker(t)}. ${t.description}`
      );
      return `## Tools - ${label}\n\n${items.join("\n")}`;
    })
    .filter(Boolean)
    .join("\n\n");

  // Name the CALLABLE route and the price, not just the page. An agent reading
  // llms.txt could see that a pack existed but had to make another hop to learn
  // what it cost or how to invoke it, so the one-call purchase was a paragraph
  // of prose instead of an address.
  const packItems = SKILL_PACKS
    .map((p) => {
      const price = PACK_PRICES[p.slug] ?? 0.05;
      return `- [${p.title}](${baseUrl}/skills/${p.slug}): ${p.tagline} (\`${p.slug}\`, ${p.toolSlugs.length} tools in one call: \`POST ${baseUrl}/api/skill/${p.slug}\`, $${fmtExecTierUsd(price)}${p.priceUnit ? ` ${packPriceUnit(p)}` : ""}, one x402 payment)`;
    })
    .join("\n");

  // Chain, asset and CAIP-2 id only: which facilitator settles a chain is an
  // operating detail, not something a buyer needs to pay. What a chain adds
  // to a price (its floor, its settlement premium) is stated once, in the
  // x402 paragraph, from the same maps the 402 prices through.
  // A chain whose settling facilitator publishes each settlement on its
  // public index (FACILITATOR_PUBLIC_INDEX_CHAINS) says so on its line.
  const indexed = new Set(publicIndexChains());
  const chainItems = Object.entries(CHAIN_PAGES).filter(([, c]) => !railNotOffered(c.caip2))
    .map(([key, c]) => `- [${c.chainName}](${baseUrl}/${key}): ${c.caip2 === "eip155:4663" ? robinhoodAssetText(c.asset) : c.asset} (\`${c.caip2}\`)${indexed.has(key) ? `; the facilitator that settles it publishes each settlement on its public index (${baseUrl}/privacy#${PUBLIC_INDEX_ANCHOR})` : ""}`)
    .join("\n");
  // Tempo (its MPP charge) and Lightning (sats on its wires) after the x402
  // chains, each while its switch is on; /tempo and /lightning are served on
  // the same reads (src/tempo-page.js, src/lightning-page.js).
  const tempoRail = mppMethodsSummary().tempo;
  const otherRailItems = [
    tempoRail ? `- [Tempo](${baseUrl}/tempo): ${tempoRail.currencies.map((c) => c.label).join(" or ")} over MPP (\`eip155:${tempoRail.chainId}\`)` : "",
    lightningAnyEnabled() ? `- [Lightning](${baseUrl}/lightning): bitcoin in sats (${lightningWires().map((w) => w.name).join(", ")})` : "",
  ].filter(Boolean).map((l) => `\n${l}`).join("");

  return `# Agent402.Tools

> ${frontDoorLead({ mpp: mppMethodsSummary().enabled })}${cardPaySentence(baseUrl, { source: OWN_SURFACE_SOURCES.llmsTxt }) ? ` ${cardPaySentence(baseUrl, { source: OWN_SURFACE_SOURCES.llmsTxt })}` : ""} ${leadSentence({ mpp: mppMethodsSummary().enabled, receipts: receiptsServed() })} ${SUPPORT_LINE} The applied layer of Agentic Finance (explainer: /agentic-finance). ${leadCapabilities(catalog)} Call an endpoint, receive an HTTP 402 carrying ${mppMethodsSummary().enabled ? "both offers (x402 PAYMENT-REQUIRED and MPP WWW-Authenticate: Payment)" : "the x402 offer (PAYMENT-REQUIRED)"}, and settle from your own wallet - USDC via x402${mppRailsProse()}${stripeEnabled() ? ", or by **card** on premium tools >= $0.50 (a card payment token over MPP's \`stripe\` charge method - no wallet, no stablecoin)" : ""} - or, on ${powCount} tools, pay with proof-of-work (CPU) and skip the wallet entirely. ${noSignupSentence("No human, no signup, no API key: the payment is the identity.")} Per-call prices from $0.001 (the metered gateway quotes each request from its body) - most tools ${TYPICAL_PRICE_RANGE.text}, with premium AI and media tiers higher and multi-tool packs ${PACK_PRICE_RANGE.text}; every price is in /api/pricing and quoted in the 402.
${taskTableBlock(catalog)}
Base URL: ${baseUrl}

**Open source and two-sided.** Agent402 is a hosted pay-per-call service with 500+ ready tools for agents to buy over HTTP or MCP (live web search + cited answers, browser rendering, PDFs, images, live financial / crypto / macro data, SEC EDGAR, wallet-keyed memory, a metered model gateway, finished reports), a neutral cross-seller index and on-chain leaderboard for the whole x402 ecosystem, and \`agent402-tollbooth\` for API sellers to charge AI crawlers per request. The server's code is open source (AGPL-3.0-or-later) and the published packages are MIT. ${isHostedService(baseUrl) ? "Maintainer: Havok Holdings LLC. " : ""}Read every line and run it yourself: ${REPO_URL}

**Why pay here (${countWord(whyPointsPlain().length)} first-party differences, each proven on a live surface - full section: /docs#why).** ${whyPointsPlain().map((line, i) => `(${i + 1}) ${line}`).join(" ")} Metered usage pricing: \`POST /v1/metered/chat/completions\` quotes each request from its body; finished reports and monitors: /reports and /monitors; sourcing from other sellers: \`POST /api/route/execute\`; proof: /status and /revenue.

**This is machine-to-machine commerce, and you can verify it.** Run the full loop with no human and no funds - \`node scripts/demo-payment.js\` discovers the catalog, gets quoted over HTTP 402, pays with compute, and uses the result. Every stablecoin call settles on-chain on the rail the buyer chose, to the payTo its 402 named ${isHostedService(baseUrl) ? "(on Base that is agent402.base.eth, verifiable on Basescan, except for any route that /.well-known/x402 lists under payToByRoute)" : "(the address /.well-known/x402 lists, verifiable on that chain's explorer)"}; live economy stats are at ${baseUrl}/api/stats and ${baseUrl}/api/reliability is a machine-readable reliability report (each claim with a verification URL). ${baseUrl}/api/spend-statement is a buyer's own signed spend statement and ${baseUrl}/api/tool-fingerprints lists each tool's fingerprint.

**Why agents use this instead of building it themselves.** You cannot sign up for anything: the useful web hides behind signups, captchas, API keys, and credit cards, none of which an autonomous agent can obtain - every capability here needs only the credential an agent already holds (its wallet, or its CPU). Capabilities your sandbox lacks (a headless browser, network egress, durable disk) are here because agents cannot self-host them mid-task. State survives the session and even crosses owners via wallet-keyed \`/api/memory\`. One x402-wrapped fetch (or the MCP server) covers the whole catalog - published schemas, per-call prices quoted before payment, the tools CI can run without third-party keys tested before every deploy, billed verifiably on-chain.

**No wallet? Pay with compute (proof-of-work).** ${powCount} tools accept a sha256 proof-of-work puzzle (a fraction of a second of CPU) instead of USDC - no money and no AI tokens (no model in the serving path of these tools). Get a challenge at \`${baseUrl}/api/pow/challenge?slug=hash\`, find an integer nonce so that \`sha256(challenge + ":" + nonce)\` has at least ${POW_DIFFICULTY} leading zero bits, then resend the request with header \`X-Pow-Solution: <token>:<nonce>\`. **The response has two different fields and you use both: hash the \`challenge\` (32 hex chars), submit the \`token\` (the longer signed string).** Submitting the challenge you just hashed returns a 402 that looks exactly like an unpaid request, so this is the one step worth reading twice. ${trialSentence({ code: (x) => `\`${x}\`` })} The network / browser / storage tools that need wallet-bound identity or live egress stay wallet-only.

**Pay with USDC (x402).** Wrap fetch with \`@x402/fetch\`, register the exact EVM scheme with your signer, and call normally - the 402 is decoded, paid, and the result returned. Settlement uses ${RAILS_OR}; gas is sponsored by the facilitator on EVM chains, so callers need only hold the stablecoin${floorClause() ? ` (${floorClause()})` : ""}.${premiumClause() ? ` A chain's settlement premium is in the 402 and in \`/api/pricing\` (\`payment.premiumUsdByNetwork\`): ${premiumClause()}.` : ""} Send an \`Idempotency-Key\` header for safe retries: the same key, route and body within 10 minutes returns the original result (answers up to ${IDEM_MAX_BODY_LABEL}) without paying again ${KEYED_REPLAY_WHO}. ${KEYED_REPLAY_ELSE}${gatewayNanopaymentsLine()}${paymentChannelsLine()}${signedOffersLine(baseUrl)}${(upstreamKeyAnyTool() ? upstreamKeyLine(catalog) : "")}${sponsoredLlmsParagraph(baseUrl) ? ` ${sponsoredLlmsParagraph(baseUrl)}` : ""}${buyUsdcLlmsLine(baseUrl) ? `\n\n${buyUsdcLlmsLine(baseUrl)}` : ""}

**${creditsSalesEnabled() ? "Pay with a prepaid credits key." : "Already hold a prepaid credits key?"}** ${creditsSalesEnabled() ? `Packs are sold by ${creditsPayPhrase()} at ${baseUrl}/credits${((l) => (l.length ? `; what each covers, from list prices: ${l.join("; ")}` : ""))(packCoverageLines(catalog))}. ${creditsNoSdkSentence()} ${CREDITS_BUYER_SENTENCE} Check a balance any time at ${baseUrl}/credits/account.${creditsPurchaseAgentSentence(baseUrl) ? ` ${creditsPurchaseAgentSentence(baseUrl)}` : ""}` : "New credits are not on sale; a key already issued keeps working."} Send it as \`Authorization: Bearer a402_...\` on any paid tool except the ones that buy from an outside seller (the router's execute tiers, seller-payability, decide-execute and the flight routes), which take a wallet payment - the list price is held before the call and debited only on ${SUCCESS_ANSWER}; \`X-Credits-Balance\` rides on every answer and \`GET ${baseUrl}/api/credits/balance\` reports the key. agent402-mcp (AGENT402_CREDITS_KEY) and agent402-client ({ creditsKey }) support it. Identity-bound tools (${identityBoundList}) still need an EVM x402 wallet - the payment is the identity there, so credits keys and Tempo are refused on them.${awsBillLine(baseUrl) ? `\n\n${awsBillLine(baseUrl)}` : ""}

${reportsParagraph(baseUrl, tools)}

**Crypto derivatives, DeFi and Solana intel.** Live perpetuals, no exchange account: \`POST /api/perp-markets\` (${priceOfSlug("perp-markets")}) snapshots every listed perp, \`POST /api/perp-funding\` (${priceOfSlug("perp-funding")}) and \`POST /api/perp-funding-screener\` (${priceOfSlug("perp-funding-screener")}) read funding rates now and across the book, and \`POST /api/perp-basis\` (${priceOfSlug("perp-basis")}), \`POST /api/perp-open-interest\` (${priceOfSlug("perp-open-interest")}), \`POST /api/perp-klines\` (${priceOfSlug("perp-klines")}) and \`POST /api/perp-orderbook\` (${priceOfSlug("perp-orderbook")}) cover premium, OI, candles and depth. Computed market answers: \`GET /api/funding-screener\` (${priceOfSlug("funding-screener")}) compares one coin's funding across the listed venues, on 8-hour rates, \`GET /api/stablecoin-depeg-watch\` (${priceOfSlug("stablecoin-depeg-watch")}) flags USD stablecoins off their peg now, over 24 hours and over 7 days, and \`GET /api/exchange-spread\` (${priceOfSlug("exchange-spread")}) measures one coin's price on each venue against the median. DeFi: \`GET /api/lending-rates\` (${priceOfSlug("lending-rates")}) reads Aave v3 and Compound v3 supply and borrow rates from the contracts, \`GET /api/defi-screener\` (${priceOfSlug("defi-screener")}) screens DeFi tokens by turnover, momentum and drawdown, \`GET /api/dex-volume-board\` (${priceOfSlug("dex-volume-board")}) ranks a network's DEXes by volume share, \`GET /api/dex-pool-health\` (${priceOfSlug("dex-pool-health")}) measures one pool's liquidity, churn and wallet mix, and \`GET /api/chain-board\` (${priceOfSlug("chain-board")}) ranks chains by native asset. Solana: ${hasSlug("sol-token-safety") ? `\`POST /api/sol-token-safety\` (${priceOfSlug("sol-token-safety")}) reads a mint's on-chain risk facts (authorities, liquidity, holder concentration), \`POST /api/sol-token-report\` (${priceOfSlug("sol-token-report")}) is the full report's facts, and \`POST /api/sol-token-holders\` (${priceOfSlug("sol-token-holders")}), ` : ""}\`POST /api/sol-token-pairs\` (${priceOfSlug("sol-token-pairs")}), \`POST /api/sol-trending\` (${priceOfSlug("sol-trending")}) and \`POST /api/sol-price\` (${priceOfSlug("sol-price")}) cover ${hasSlug("sol-token-holders") ? "concentration, " : ""}pairs, trending and prices. Market context: \`POST /api/crypto-indicators\` (${priceOfSlug("crypto-indicators")}), \`POST /api/crypto-market-pulse\` (${priceOfSlug("crypto-market-pulse")}), \`GET /api/coin-profile\` (${priceOfSlug("coin-profile")}), \`GET /api/coin-price-by-contract\` (${priceOfSlug("coin-price-by-contract")}) and \`GET /api/coin-ohlc\` (${priceOfSlug("coin-ohlc")}; candle statistics computed here, no candles). Raw chain reads: \`POST /api/asset-transfers\` (${priceOfSlug("asset-transfers")}), \`POST /api/token-balances\` (${priceOfSlug("token-balances")}), and \`POST /api/tx-receipt\` (${priceOfSlug("tx-receipt")}); \`POST /api/token-price-history\` (${priceOfSlug("token-price-history")}) answers look-back statistics computed from a token's price history, not the series. Whole-site structure on demand: \`POST /api/site-map\` (${priceOfSlug("site-map")}) and \`POST /api/site-crawl\` (${priceOfSlug("site-crawl")}).

**Image understanding (vision).** \`POST /api/image-describe\` (${priceOfSlug("image-describe")} an image, model-backed) answers one question about one or several photos, and \`POST /api/page-images\` (${priceOfSlug("page-images")}) lists every photo on a web page, sliders and galleries included, so the two together answer a question from a page's photos. Neither identifies a person.

**Images and video, flat per call.** Text-to-image and text-to-video on the OpenAI wire, priced per picture or per clip rather than per token: \`POST /v1/images/fast\` (${priceOfSlug("v1-images-fast")}, budget), \`POST /v1/images/pro\` (${priceOfSlug("v1-images-pro")}, higher fidelity), \`POST /v1/images/generations\` (${priceOfSlug("v1-images")}, flagship), \`POST /v1/images/edits\` (${priceOfSlug("v1-images-edit")}, edit up to four reference images with a prompt), \`POST /v1/pro/images/edits\` (${priceOfSlug("v1-images-edit-pro")}, the same edit on a higher-fidelity model at its 2K setting, for a series that keeps one character) and \`POST /v1/videos/generations\` (from ${priceOfSlug("v1-videos")}, one 720p clip, MP4 inline base64: 4 silent seconds unless the body sets \`seconds\` from 4 to 10 or \`audio: true\`, priced per second and quoted in the 402). The lowest-priced clip is \`POST /v1/videos/clip-lite\` (${priceOfSlug("v1-videos-clip-lite")}, one silent 4-second 480p clip from one model with no failover). To animate a picture you already have, \`POST /api/image-animate\` (from ${priceOfSlug("image-animate")}, model-backed) takes a PNG or JPEG as base64, a data: URL or an https URL plus a motion prompt and returns the same clip opening on that picture. Point any OpenAI SDK at base_url ${baseUrl}/v1 and call the path you want. A failed or timed-out generation answers 400 or above, which is not settled on x402 (an image or video prompt the provider's content filter stops answers 422 with reason content_filtered).${SETTLE_FIRST_SENTENCE ? ` ${SETTLE_FIRST_SENTENCE} An image route can be one of them; a video route never is.` : ""} A wallet payer whose video request timed out can send the same request again unchanged within the window the 504 names to collect the same clip.

**A failed x402 call is not charged, and you can check it per response.** ${SETTLE_FIRST_SENTENCE} Settlement runs AFTER the tool handler and only completes for a successful (under-400) response: an error, a capacity 503, or an upstream 502 cancels settlement inside the payment middleware itself, so no money moves and there is nothing to claim. The exception is a Tempo push payment, sent before the call runs: if the call then fails, it is recorded as a refund owed to the paying wallet.

Determine it from the response you already hold, without asking us:

- **No \`PAYMENT-RESPONSE\` header** - nothing settled. You were not charged on x402. Safe to retry. ${LATE_SETTLE_EXCEPTION}
- **\`PAYMENT-RESPONSE\` present, receipt \`success: false\`** - settlement was attempted and REJECTED (a facilitator declining produces a 402 with this shape). You were not charged on x402. Safe to retry with a fresh authorization. ${UNCONFIRMED_RECEIPT_EXCEPTION}
- **\`PAYMENT-RESPONSE\` present, receipt not \`success: false\`, status under 400** - charged and served. Normal.
- **\`PAYMENT-RESPONSE\` present, receipt not \`success: false\`, status 400 or above** - the residual case: a settlement completed without a successful response. Do NOT blind-retry; this is the one shape where money may have moved without service. We count and alarm on it as an incident rather than claim it cannot happen.

${PAYMENT_RETRY_VERBS_NOTE}

An x402 authorization pays for one call. If its answer was lost, first re-send the same request with the same signed payment. If the first send carried an \`Idempotency-Key\`, send that same key, or the answer is not returned. A file is kept only for a call that carried a key. A fresh signature is a new payment. After a refusal, sign a fresh one unless its retry is same-payment, watch-transaction or check-wallet. Send an \`Idempotency-Key\` header: a retry of an already-served paid call within 10 minutes replays the original result instead of charging again ${KEYED_REPLAY_WHO}. ${KEYED_REPLAY_ELSE}${sanctionsGeoBlockEnabled() ? " A request from a region this service does not serve is answered `451` (reason `unavailable_in_region`) before any payment is verified or settled: an x402 payment is not charged, and a Tempo push transfer it names is not claimed." : ""}${returningWalletSentence() ? ` ${returningWalletSentence()}` : ""} A request re-sent with the same signed EVM payment (same nonce, route and body) inside the replay window (answers up to ${IDEM_MAX_BODY_LABEL}) is answered from its first answer too, marked \`X-Replayed-Answer: 1\`, with no second settlement (identity-bound routes, routes with a lasting effect and streamed calls excepted). **Slow routes** (marked "slow" in the tool lines below, with their typical and maximum seconds; \`async\` on each /api/pricing row) run longer than many HTTP clients wait: send the paid call with \`Prefer: respond-async\` to get \`202\` and a job link at once, then poll \`GET /api/jobs/{id}\` (free, honor \`Retry-After\`) until \`status\` is \`completed\` or \`failed\`; \`state\` (queued, running, succeeded, failed), \`stage\`, \`progress\` and \`etaSeconds\` say where it is. Payment settles only on the delivered answer, except a Tempo transfer sent before the call, which is repaid after on-chain proof if the run fails; agent402-client and agent402-mcp do this on their own. **Making many calls? Pay once instead of signing each one.** Exact x402 is one signature and one settlement per request, which is the wrong shape at volume. On the metered gateway, a one-time Permit2 approval for USDC on Base makes the per-request quote a CEILING and the call settles actual usage plus the per-request fixed part the quote carries, under it (\`npx agent402-model-provider permit2-approve\`); it stays per-request priced and settles only on ${SUCCESS_ANSWER}. A prepaid credits key${creditsKeyQualifier()} also skips the per-call signature.

The settlement rule: on x402 a response of 400 or above is not settled, and each response shows whether anything settled, so you can check it yourself. ${SETTLE_FIRST_SENTENCE}

**MPP clients are first-class (dual-stack), and now a native second method too.** Paid endpoints also speak MPP (Machine Payments Protocol, the IETF-track \`Payment\` HTTP auth scheme), except a route \`/api/pricing\` marks \`x402Schemes: ["upto"]\` (x402 upto or prepaid credits) or \`paymentMethods: ["credits"]\` (a credits key only): the same 402 carries \`WWW-Authenticate: Payment\` challenges, listed in this order: ${mppMethodsProse() || "none on this instance (MPP_SECRET_KEY / TEMPO_API_KEY unset)"}. ${mppMethodsSummary().enabled && mppOfferGateSentence() ? `${mppOfferGateSentence()} ` : ""}${visaCliMppSentence() ? `${visaCliMppSentence()} ` : ""}\`/openapi-full.json\` publishes the same offers, in the same order, per route (\`x-payment-info.offers\`). A stock mppx client pays the first challenge it has a method for, so a wallet holding Tempo funds pays over Tempo; a client whose Tempo credential was just refused is shown the \`evm\` challenge first for a while. Settled responses return a signed \`Payment-Receipt\` header either way. An \`mppx\` client (\`Fetch.from\` with \`evm.charge\` or \`tempo.charge\`) works out of the box - same URL, same price, whichever method your client speaks.${connectorWires().mpp ? ` The hosted MCP connector at \`${baseUrl}/mcp\` pays the same way: a wallet-only tool answers with a readable tool result carrying the challenges in \`_meta["org.paymentauth/payment-required"]\` (a refused credential is JSON-RPC -32043), and an MCP client wrapped with mppx's \`McpClient.wrap()\` pays and retries on its own (receipt in \`_meta\`).` : ""}${mppSessionsLine(baseUrl)}${mppStartHereBlock ? `\n\n${mppStartHereBlock}` : ""}${lightningLlmsLine(baseUrl)}

**How to read our 402 if you only speak one dialect.** The same response carries BOTH headers${mppMethodsSummary().enabled && mppOfferGateClause() ? ` (except that ${mppOfferGateClause()})` : " unless the request asks for x402 offers only"} - \`WWW-Authenticate: Payment\` is additive, never a replacement for the real x402 \`PAYMENT-REQUIRED\` header (full \`accepts\` array, \`exact\` scheme, EIP-3009). A client that hard-fails on an unrecognized \`WWW-Authenticate\` scheme instead of also checking for \`PAYMENT-REQUIRED\` will bail with something like "no supported rail" on a 402 it could have paid. If your parser only understands one of the two dialects, check for the header it understands FIRST rather than trusting whichever header happens to be read first; do not treat an unrecognized \`WWW-Authenticate\` scheme as "this server has no payment option for me." The JSON body of every paywall 402 also carries the same PaymentRequired object as the \`PAYMENT-REQUIRED\` header (\`x402Version\`, \`accepts\`, \`resource\`, \`extensions\`), beside our own fields; the header is authoritative. ${smallHeaderLimitText()}

## Call a model (metered, the default)
The model gateway's default route is metered: ${meteredRoutesInline()} (OpenAI chat, Anthropic Messages and OpenAI Responses wires), no key and no account, from ${meteredFromPrice()} a call. Model-backed: third-party models answer. ${gatewayProductSentence({ receipts: receiptsServed() })} ${meteredQuoteSentence()}

\`\`\`bash
${meteredCurl(baseUrl)}
\`\`\`

${flatTiersLine()}

## Key machine surfaces
- [/agents.md](${baseUrl}${AGENTS_MD_PATH}): the front door for an agent in markdown - the first call and its price, access with no account or API key, when to use the service and when not to, the recovery contract, then how to connect and pay
- [/SKILL.md](${baseUrl}/SKILL.md): agent-onboarding skill sheet - setup (MCP server / SDK / plain HTTP), discover, pay (x402, MPP or proof-of-work), read the 402, common issues. Start here if you are setting Agent402 up for the first time
- [/docs/scripts](${baseUrl}/docs/scripts): paid calls in curl, Python and Node - with a credits key or a wallet, what each error looks like, a budget for one job, and many calls or long ones
- [/guides](${baseUrl}/guides): every guide by task - paying, verifying, selling, crawlers and the model gateway
- [/guides/pay-for-an-api-without-signing-up](${baseUrl}/guides/pay-for-an-api-without-signing-up): how an agent pays for an API with no account or key - the 402 quote, the wallet signature, the receipt, and proof-of-work for the pure-CPU tools
- [/guides/verify-signed-receipts](${baseUrl}/guides/verify-signed-receipts): checking a paid call - what a signed receipt names, where it arrives, and how to verify it offline or with one free call.
- [/pay-per-call-api](${baseUrl}/pay-per-call-api): ${creditsSalesEnabled() ? "a pay-per-call API for AI agents paid by credit card, with no crypto wallet - three steps to a first call, what a call costs, and the wallet path" : "what a pay-per-call API is and how one call is paid"}
- [/paid-mcp-tools](${baseUrl}/paid-mcp-tools): ${creditsConnectorOn() ? `our connector for Claude (remote MCP) with 500+ pay-per-call tools, paid by ${creditsPayShort({ noCrypto: true })} from credits under a daily cap - the address, the steps and what to ask` : "one MCP server with the whole catalog, paid per call"}
- [/ai-chat](${baseUrl}/ai-chat): AI chat in the OpenAI and Anthropic formats, paid per call (model-backed); these routes alone as OpenAPI: ${baseUrl}/ai-chat/openapi.json
- [/images-and-video](${baseUrl}/images-and-video): an image or a short video from a prompt, and image edits, paid per call (model-backed); these routes alone as OpenAPI: ${baseUrl}/images-and-video/openapi.json
- [/markets](${baseUrl}/markets): blockchain data, paid per call: perpetual funding rates, stablecoin pegs and SQL over Base and Solana; these routes alone as OpenAPI: ${baseUrl}/markets/openapi.json
- [/weather](${baseUrl}/weather): many sites ranked by weather risk in one call (weather-risk-brief), three worked jobs, and the other weather tools: forecasts, history, air quality, alerts, flood and climate risk, each tool with its price. Weather data by Open-Meteo.com (CC BY 4.0)
- [/insider-trades-api](${baseUrl}/insider-trades-api): SEC Form 4 filings against a US ticker by API, and the model-backed insider flow report; public SEC data, information only, not investment advice
- [/crypto-history-stats-api](${baseUrl}/crypto-history-stats-api): a coin's past year as computed statistics by API (one-year return, largest drawdown, annualized volatility) and a stablecoin's worst distance from its peg over 24 hours and 7 days; computed figures, not a price series; Powered by CoinGecko (https://www.coingecko.com/en/api); information only, not investment advice
- [/api/search](${baseUrl}/api/search): live web search (title, URL, snippet). Start here to discover pages; follow with extract or answer
- [/api/answer](${baseUrl}/api/answer): cited answer grounded in live web search results
- [/api/search-news](${baseUrl}/api/search-news): live news search for current events / headlines
- [/api/find](${baseUrl}/api/find): resolve a task description to the best-matching tools with route, price, input schema, and a ready example (GET \`?q={task}\` or POST \`{"task":"..."}\`) - long-tail discovery behind the flagships. A task that names several steps ("get the price, then compute RSI") also returns a free \`plan\`: each step ranked the same way, with an estimated total. The same search answers at [/.well-known/search](${baseUrl}/.well-known/search): GET \`?q={task}\`, or QUERY with the task in the body, as JSON or, with \`Accept: text/markdown\`, a Markdown list. ${searchNotice()}
- [/api/route](${baseUrl}/api/route): Smart Order Router - rank tools across every x402 seller crawled from public registries; \`include:"external"\` excludes Agent402 for neutral cross-seller discovery
- [/api/route/execute](${baseUrl}/api/route/execute): the SOR that also PAYS. Send a task, and Agent402 resolves the best-matching tool, buys the result from the seller over x402 (any proven seller in the open index, not just ours), and sells it to you with a receipt - one payment, one request, one wallet. You never hold a wallet on their chain or sign up with them. \`{"task":"...","include":"external"}\`. Proportional tiers: ${execTierSentence} - an over-cap task gets a self-correcting 409 naming the tier that fits${catalog["POST /api/decide"] ? `\n- [/api/decide](${baseUrl}/api/decide): a paid decision. Describe a job; get a call-ready plan over this catalog and outside x402 sellers with a recently verified 402: steps, fallbacks, params that validate against each tool's schema, cost and latency estimates. Depth quick $${decidePrices().quick} / plan $${decidePrices().plan} / full $${decidePrices().full}. The ranking formula has no first-party term and every tool carries firstParty. The fee returns as a ${decideCreditHours()}-hour credit toward \`POST /api/decide/execute\`, which runs the plan and is paid from a wallet on Base (it buys from outside sellers with our wallet, so a prepaid credits key or a card does not pay it; third-party steps at the seller's price plus a ${decideRoutingFeePct()}% markup). Its 402 lists \`upto\` first: sign the budget as a ceiling and only what the run spent is charged; \`exact\` follows at the plan's listed step prices, and any part a run does not spend is repaid on chain. A decisionId is kept 30 days; execute it again with \`"replan":true\` to plan the saved task again on current prices and reliability first (the decision price for its depth is added to the quote; the answer's \`replanned\` field lists each changed step). Report outcomes free at \`POST /api/decide/feedback\`.` : ""}
- [/api/index](${baseUrl}/api/index): the seller index, PAGINATED - one page, 250 max, never the whole set. The response says so: complete false, a Link header with rel=next, and sellerCount for the total. For ONE origin use ?seller=<host>, which pages nothing and returns its full row with crawl history (toolCount is the routes held; toolsTotal and toolsCapped say when a listing was cut at the per-seller cap)
- [/api/leaderboard](${baseUrl}/api/leaderboard): public on-chain ranking of x402 sellers by Base USDC settled volume, served as the TOP N and never the whole board - 25 rows by default, 50 the ceiling, and \`totalSellers\` carries how many are ranked in all, so a seller you cannot see in the rows may simply rank below them. Only sellers that SETTLED inside \`windowServed\` rank at all (pipeline: public x402 discovery registry → \`eth_getLogs\` on Base USDC → per-call ceiling filter, reported as \`maxCallUsd\` → aggregate by payTo; params \`?sort=usd|calls\`, \`?top=N\`, \`?include=external|all\`) - same data as the MCP tool \`sellers.list\` (${sellersListWhere()}) and the \`agent402-client\` SDK method \`topSellers()\`
- [/api/mpp-index](${baseUrl}/api/mpp-index): the MPP seller index (live-verified WWW-Authenticate: Payment sellers with the payment offers their real 402 makes: method, recipient, currency, chain)
- [/api/mpp-leaderboard](${baseUrl}/api/mpp-leaderboard): on-chain ranking of MPP sellers by inbound USDC.e transfers on Tempo to their live recipient (window, distinct payers, volume; \`routable\` = the router will pay them)
- [/api/x402-stats](${baseUrl}/api/x402-stats): the x402 ecosystem in figures as JSON (page: [/x402-stats](${baseUrl}/x402-stats)): sellers and tools from the open index, and \`chains\`, one row per chain we accept with its 7-day settlement count, or \`counted: false\` and a \`reason\` when no reading is in hand
- [/.well-known/x402](${baseUrl}/.well-known/x402): one-fetch service manifest (identity, payment options, capability map, MCP, trust signals)${requestBoardOn() ? `
- [${BOARD_FEED_PATH}](${baseUrl}${BOARD_FEED_PATH}): ${BOARD_LLMS_LINE}; the page is [${BOARD_PAGE_PATH}](${baseUrl}${BOARD_PAGE_PATH})` : ""}${a2aEnabled() ? `
- [/.well-known/agent-card.json](${baseUrl}/.well-known/agent-card.json): our A2A ${A2A_VERSION} agent card (also at /.well-known/agent.json). It names one endpoint, JSON-RPC at \`POST ${baseUrl}${A2A_PATH}\`: send a text message to find tools, or a data part \`{"tool": "<slug>", "input": {...}}\` to run one and get its result as the task's artifact. A credits key pays a task that waits only with the data part \`{"pay": true}\` ([/docs/A2A](${baseUrl}/docs/A2A))` : ""}
- [/mcp/server-card](${baseUrl}/mcp/server-card): our MCP server card (also at /.well-known/mcp/server-card.json) - name, version and the streamable HTTP endpoint at /mcp, as the connector reports them at initialize. Each listed tool's definition fingerprint (sha256, the same value as its tools/list \`_meta["tools.agent402/fingerprint"]\`) is at [/mcp/fingerprints.json](${baseUrl}/mcp/fingerprints.json), also linked from the card: pin it when a tool is approved and review the tool again when it changes
- [/.well-known/agent-registration.json](${baseUrl}/.well-known/agent-registration.json): our ERC-8004 registration file. ${erc8004AgentId(baseUrl) ? `The identity is agent ${erc8004AgentId(baseUrl)} in the registry at ${ERC8004_IDENTITY_REGISTRY.chain}:${ERC8004_IDENTITY_REGISTRY.address}, owned by the wallet our 402s name as payTo, and the` : "The"} file lists every way to reach us with x402Support declared
- [/api/reliability](${baseUrl}/api/reliability): structured reliability / SLA report with a verification URL per claim
- \`GET /api/reputation?seller=<host>\`: one outside seller's 30-day reputation as this server measured it; each metric and its method in /llms-full.txt
- [/api/scorecard](${baseUrl}/api/scorecard): buyer scorecard per UTC month from our sales ledger: outside paying wallets, returning and multi-day wallets, settled paid calls and USD by network; our own wallets and test traffic left out, counts of 1 or 2 read "<3" (page: [/scorecard](${baseUrl}/scorecard))
- [/api/pricing](${baseUrl}/api/pricing): machine-readable catalog (every endpoint, price, category, docs URL)
- \`GET /api/refunds?tx=<transaction>\`: free refund status of one transaction's payments, keyed by its own on-chain payment transaction (0x plus 64 hex on EVM chains, a signature on Solana, a transaction id on Stellar or Algorand): \`found\`, \`status\` (owed, sending, held, remitted, paid, void or none; remitted: unclaimed for three years and paid to the state's unclaimed property program, where the owner claims it), \`priceUsd\`, \`network\`, explorer links, our \`refundTx\` once sent, and \`refunds\` (every refund recorded for that transaction, where more than one payment settled in it). It answers that one transaction only, never a wallet's list, and an unknown transaction answers \`none\` in the same shape (also at /api/refunds/lookup)
- [${PAYEE_SCREEN_PATH}](${baseUrl}${PAYEE_SCREEN_PATH}): free check of one payee address against the OFAC SDN list before you pay it (\`?address=<payTo>\`): \`listed\` true or false, nothing stored
- [${SPEND_STATEMENT_PATH}](${baseUrl}${SPEND_STATEMENT_PATH}): your own paid calls over a window, signed with the receipt key, free; prove the account with a credits key, a wallet session or a one-time wallet signature, never a parameter
- [/openapi.json](${baseUrl}/openapi.json): OpenAPI 3.1 spec with every tool's input schema and price (\`?category=\`, \`?tag=\` or \`?tool=\` for a part with output schemas and samples; all of them: ${baseUrl}/openapi-full.json; markdown by category: /tools.md)
- [/tools/{slug}.md](${baseUrl}/tools.md): every tool page as markdown - what the tool does, its catalog price, how to pay, its input fields, the example request and a sample answer, and its JSON forms. Guides and docs too (\`/guides/{slug}.md\`, \`/docs/{slug}.md\`), and the seller and payment pages (\`/sell.md\`, \`/how-to-pay.md\`); each of these pages answers its markdown to \`Accept: text/markdown\`
- [/api/wishes](${baseUrl}/api/wishes): the demand board, aggregated; request a tool we do not have yet with \`POST /api/wish\` (clustered by demand; repeated asks get built). ${requestNotice()}
- [/terms](${baseUrl}/terms): terms of service + acceptable-use policy - using the service (including programmatically) constitutes acceptance
- [/health](${baseUrl}/health): health check

## More guides and task pages
- [/guides/sec-filings-api-for-ai-agents](${baseUrl}/guides/sec-filings-api-for-ai-agents): SEC filings API for AI agents, pay per call - latest 10-K, 10-Q and 8-K, XBRL financials, Form 4 insider trades and EDGAR full-text search, each route with its price
- [/guides/crypto-price-api-for-ai-agents](${baseUrl}/guides/crypto-price-api-for-ai-agents): crypto price API for AI agents, pay per request - checked current prices by symbol, contract address or Solana mint, up to 25 coins a request
- [/guides/web-scraping-api-for-ai-agents](${baseUrl}/guides/web-scraping-api-for-ai-agents): web scraping API for AI agents, pay per call - a page or PDF as markdown, JavaScript pages in a real browser, and site crawls
- [/guides/headless-browser-api-for-llm-agents](${baseUrl}/guides/headless-browser-api-for-llm-agents): headless browser API for LLM agents, pay per call - a JavaScript page as markdown, a screenshot, or a multi-step browser session, each route with its price
- [/guides/web-search-api-with-citations-for-ai](${baseUrl}/guides/web-search-api-with-citations-for-ai): web search API with citations for AI agents - a written, cited answer from live search results (model-backed), ranked web and news results, each route with its price
- [/guides/barcode-decoding-api-for-ai-agents](${baseUrl}/guides/barcode-decoding-api-for-ai-agents): barcode decoding API for AI agents - a QR code, DataMatrix or 1D barcode read from an image, free with proof-of-work or paid per call, plus food product lookup by UPC or EAN
- [/guides/tools-for-ai-agents-no-api-key](${baseUrl}/guides/tools-for-ai-agents-no-api-key): tools for AI agents with no API key - ${creditsConnectorOn() ? "the pure-CPU tools free with proof-of-work, the rest paid per call by card through the connector or from a wallet" : "pure-CPU tools run free with proof-of-work, and the rest are paid per call from a wallet over x402"}
- [/guides/one-api-for-search-screenshots-pdf-ocr](${baseUrl}/guides/one-api-for-search-screenshots-pdf-ocr): one API with hundreds of tools - web search, screenshots, PDF reading and OCR, each with its price per call
- [/guides/add-paid-tools-to-mcp-client](${baseUrl}/guides/add-paid-tools-to-mcp-client): an MCP server with paid tools, pay per use - agent402-mcp from npm in Claude Code, Codex or Grok Build, paid from a wallet${creditsSalesEnabled() ? " or a credits key" : ""} under spend caps
- [/guides/buying-at-volume](${baseUrl}/guides/buying-at-volume): buying in bursts - the per-address limits and their \`Retry-After\`, retries that pay once, async jobs, spend caps and the errors to handle
- [/guides/weather-for-agents](${baseUrl}/guides/weather-for-agents): weather an agent can act on, one call per question - ensemble probabilities, degree days, solar and wind output, marine windows, river flood outlooks and site climate risk
- [/guides/content-pipeline](${baseUrl}/guides/content-pipeline): a content pipeline from paid calls - research, script, voiceover, images, transcription, subtitles, dubbing and media checks from one wallet, with the stages that run as jobs and the rail to pay on
- [/guides/agent-to-agent-payments](${baseUrl}/guides/agent-to-agent-payments): one agent paying another agent's HTTP endpoint over x402 - the 402 quote, the signed payment header, settlement, the receipt and how to verify it
- [/guides/x402-seller-reliability](${baseUrl}/guides/x402-seller-reliability): judging an x402 seller before paying - the reputation record measured from crawls and paid calls, and the router's verdict
- [/guides/charge-ai-crawlers](${baseUrl}/guides/charge-ai-crawlers): pay-per-crawl for site owners with agent402-tollbooth - people browse free, AI crawlers pay per request in USDC or with proof-of-work
- [/guides/usdc-model-gateway](${baseUrl}/guides/usdc-model-gateway): the model gateway on the OpenAI-compatible wire format, paid per call in USDC from a wallet; model-backed
- [/guides/x402-vs-mpp](${baseUrl}/guides/x402-vs-mpp): x402 vs MPP - use both; one 402 carries both offers and the client pays whichever it speaks
- [/guides/proof-of-work-free-tier](${baseUrl}/guides/proof-of-work-free-tier): the proof-of-work free tier - pure-CPU tools free with no signup, key or wallet, paid with a small sha256 puzzle per request
${mppSessionsConfigured() ? `- [/guides/${MPP_SESSIONS_GUIDE_SLUG}](${baseUrl}/guides/${MPP_SESSIONS_GUIDE_SLUG}): MPP sessions on Tempo - one deposit in a payment channel, a signed voucher per call, open, top up and close, the limits and when a call is counted\n` : ""}- [/sec-filings-and-crypto-stats-for-claude](${baseUrl}/sec-filings-and-crypto-stats-for-claude): SEC filings, company financials and computed crypto statistics in Claude through one connector, each call priced in the 402; information only, not investment advice

## Connect via MCP
- [Start here](${baseUrl}/start): connect Claude (computer or phone), Claude Code, Codex, Grok Build (formerly Cursor) or OpenCode
- [Things you can do](${baseUrl}/recipes): prompts to copy, each with the tool it runs and its price
- [Hosted MCP connector](${baseUrl}/mcp): flagship-first remote MCP (search/answer/render/${stockQuoteEnabled() ? "quote/" : ""}transcribe/memory + catalog.find / catalog.call for the 500+ long tail). Install one-liners:
  - Claude Code: \`claude mcp add --transport http -s user agent402 ${baseUrl}/mcp\`
  - Grok Build (formerly Cursor): add to \`~/.cursor/mcp.json\` → \`{"mcpServers":{"agent402":{"url":"${baseUrl}/mcp"}}}\`
  - Codex: \`codex mcp add agent402 --url ${baseUrl}/mcp\`; OpenCode: ${baseUrl}/start#opencode
  - An app that refuses a dot in a tool name: use \`${baseUrl}/mcp?tool_names=${PLAIN_TOOL_NAMES_VALUE}\` as the address (in quotes in a terminal); it lists the same tools with underscores (\`${plainToolName("catalog.search")}\` for \`catalog.search\`), and either spelling runs
  - ${connectorPayShort()}
  - Every host, verified config blocks (Claude Code, Grok Build (formerly Cursor), VS Code, Windsurf, Cline, Roo Code, OpenAI Codex CLI, Gemini CLI, Continue, ElizaOS, Amazon Bedrock AgentCore, any OpenAI or Anthropic SDK): [/guides/agent-hosts](${baseUrl}/guides/agent-hosts). Shortlinks: agent402.sh/claude, /cursor, /vscode, /windsurf, /cline, /roo, /codex, /gemini. Install script: \`curl -fsSL agent402.sh/install | sh\`
- [agent402-mcp](https://www.npmjs.com/package/agent402-mcp): npm MCP server with payment underneath (\`npx -y agent402-mcp@${AGENT402_MCP_VERSION}\`; \`init\` sets up Claude Code, Claude Desktop, Codex, Grok Build (formerly Cursor), OpenCode; optional \`AGENT_KEY\` for USDC via x402 or \`AGENT402_CREDITS_KEY\` for a prepaid credits key${creditsKeyQualifier()}). Claude Code: \`claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}\`${payerLlmsTail(baseUrl)}
${listedPlatformIntegrations().map((p) => `- [${p.name}](${baseUrl}/integrations/${p.slug}): ${p.llms}`).join("\n")}

## Framework adapters (zero-dependency npm)
- [agent402-function-calling](https://www.npmjs.com/package/agent402-function-calling): with OpenAI function calling
- [agent402-messages-tools](https://www.npmjs.com/package/agent402-messages-tools): with the Claude Messages API \`tool_use\`
- [agent402-stream-tools](https://www.npmjs.com/package/agent402-stream-tools): with the AI SDK by Vercel
- [agent402-structured-tools](https://www.npmjs.com/package/agent402-structured-tools): with LangChain.js / LangGraph
- [agent402-function-tools](https://www.npmjs.com/package/agent402-function-tools): with LlamaIndex TS
- [agent402-dev-kit-tools](https://www.npmjs.com/package/agent402-dev-kit-tools): with the Agent Development Kit (ADK)
- [agent402-agent-loop-tools](https://www.npmjs.com/package/agent402-agent-loop-tools): with Strands Agents
- [agent402-action-provider](https://www.npmjs.com/package/agent402-action-provider): AgentKit action provider (CDP, Privy, ZeroDev, viem wallets)
- [agent402-runner-tools](https://www.npmjs.com/package/agent402-runner-tools): with the OpenAI Agents SDK
- [agent402-actions-plugin](https://www.npmjs.com/package/agent402-actions-plugin): elizaOS plugin: find and call tools, paid over x402 from an EVM wallet or with a credits key
- [agent402-worker-functions](https://www.npmjs.com/package/agent402-worker-functions): with the GAME framework: a worker of catalog and flagship functions, paid over x402 from a spending key
- [agent402-model-provider](https://www.npmjs.com/package/agent402-model-provider): OpenClaw model provider: the auto-routed tier and explicit models through a local proxy, paid over x402 or with a credits key

## Sell to agents
- [/sell](${baseUrl}/sell): list your own x402 or MPP endpoint, free: buyers find it through \`/api/find\` and \`/api/route\`, and \`GET /api/index?seller=<host>\` shows how it reads
- [/marketplace/seller/<host>](${baseUrl}/marketplace/seller): a seller's own listing status as a page (last read, routes, networks, reputation, router verdict, how to ask for a re-check); [/sell/status-words](${baseUrl}/sell/status-words) explains every status word and what to do about it
- \`POST /api/index/register\` with \`{"origin":"https://..."}\` submits an x402 origin; \`POST /api/mpp-index/register\` an MPP one${freePreviewOn() ? `\n${FREE_PREVIEW_LLMS_LINE}` : ""}
- \`POST /api/index/validate\` checks a pasted manifest, OpenAPI document or 402 answer with the registration's own checks, free: nothing is fetched or listed, so a localhost or testnet build can be checked first. \`POST /api/index/check\` with \`{"origin":"https://..."}\` runs them on the live origin, still listing nothing
- \`POST /api/index/owner-choice\` with \`{"origin":"https://..."}\` reads the one word the origin serves at \`/.well-known/agent402-removal.txt\` (\`remove\`, \`list-only\` or \`listed\`) and applies it: a seller removes its own listing, or stays listed while the router does not buy from it, with no email
- [/tollbooth](${baseUrl}/tollbooth): charge AI crawlers per request on your own site, with the open-source agent402-tollbooth${((l) => (l ? `\n- ${l}` : ""))(sellerAdMentionText(baseUrl))}

## Skill packs (a whole job, one payment)
${packItems}

## Settlement chains
${chainItems}${otherRailItems}
${capDroppedSentence() ? `${capDroppedSentence()}\n` : ""}${BASE_NO_GAS_SHORT}
${chainClauses()}
${toolSections}

## Optional
- [GitHub repository](${REPO_URL}): full source, AGPL-3.0, self-hostable
${creditsSalesEnabled() ? `- [Credits keys](${baseUrl}/docs/Credits): a prepaid balance for an agent's tool calls on this server, bought by ${creditsPayShort()}; its owner can set a limit per call and per day, and one header pays most paid tools\n` : ""}- [agent402-tollbooth](${baseUrl}/tollbooth): open-source, self-hostable x402 pay-per-crawl gate for your own site
- [Skill packs JSON](${baseUrl}/api/skill-packs.json): machine-readable pack index: every skill pack with its one-call route and method, price, whether proof-of-work pays it, input schema and one input example; one pack's input as a JSON Schema document, with the same call facts and its answer shape, at \`/api/skill-packs/{slug}/schema\`
- [Catalog changes](${baseUrl}/api/catalog-changes): tools and skill packs added, retired (with the replacement) and repriced, dated, newest first (\`?since=\`, \`?kind=\`, \`?slug=\`); each pack's example input and answer shape at \`/api/skill-packs/{slug}/fixture\`
- [Tool docs](${baseUrl}/tools): human-readable documentation per tool
- [Security](${baseUrl}/security): disclosure policy with safe harbor, what data is held, key handling, controls in the serving path and on the code
- [Where we're listed](${baseUrl}/listed): the outside directories, registries and marketplaces that list this service, each linked to our entry there
- [Trust](${baseUrl}/trust): subprocessors, what is stored and where, encryption, nightly backups and restore tests, incident response
- [Conformance](${baseUrl}${CONFORMANCE_PATH}): per payment rail, the protocol features this server implements (settle after the answer, idempotency key, payment-identifier, replay guard, refund on a charged failure, hang-up forgiveness, payer sanctions screening, receipts) and the refund terms as data, computed from the serving code at each request
- [Refund terms](${baseUrl}${REFUND_TERMS_PATH}): per payment rail, whether an error answer is charged, whether a hang-up is forgiven and how a charged failure is repaid, with the refund ledger, credits and card report rules, computed from the serving code
${receiptLogListed(receiptsServed()) ? `- [Receipt log](${baseUrl}${RECEIPT_LOG_PAGE_PATH}): one root a day over the receipts this server logged, published daily in the public repository, so a receipt can be checked later with no request here; the list as JSON is at ${RECEIPT_LOG_LIST_PATH}, and a receipt's holder gets its proof by sending the receipt
` : ""}${toolReliabilityEnabled() ? `- [Per-tool reliability](${baseUrl}${TOOL_RELIABILITY_PATH}): every tool's success rate and p50/p95 latency over the last ${TOOL_RELIABILITY_WINDOW_HOURS / 24} days, each marked measured or not enough data (below ${TOOL_RELIABILITY_MIN_SAMPLE} calls)
` : ""}${isHostedService(baseUrl) ? `- [Company](${baseUrl}/company): Havok Holdings LLC, what it sells, where the proof is, role mailboxes
- [Press](${baseUrl}/press): press kit: how to write the name, logo and social card files, the press contact
` : `- [Operator](${baseUrl}/company): who runs this server and how to reach them. ${operatorIdentity(baseUrl).sentence} It runs the open source Agent402 software and is not the hosted service at agent402.tools.
`}- [Markets](${baseUrl}/markets): the keyless crypto market-data calls (market pulse, perps, options, DeFi, stablecoins, news, indicators) with one curl to copy
- [Agentic Finance](${baseUrl}/agentic-finance): what the category is and where Agent402 sits in it
- [Test your x402 client](${baseUrl}/x402-test): point any client at a real paid route and read why it was refused - which field differs from what was advertised, which schemes and networks are offered, whether the amount or the validity window is wrong. Refusals are free (an error status cancels settlement); every reason this server emits is listed there
- [x402 and MPP 101](${baseUrl}/101): the ten-minute walkthrough for people new to the space, with speaker notes and a live demo (402 quote decoded, pay with a puzzle, real receipts)
- [Glossary](${baseUrl}/glossary): x402, MPP, HTTP 402, facilitator, EIP-3009, receipts, settlement, rails, dual-stack, PoW tier, SOR, tollbooth - every term defined once, with anchors
- [x402 and MPP on Agent402](${baseUrl}/what-is-x402) / [MPP on Agent402](${baseUrl}/what-is-mpp): how each payment wire runs on this server
${guideText(`- [${GUIDE_SITE_NAME}](${GUIDE_SITE}): x402 and MPP explained, for people
`)}- [How to pay](${baseUrl}/how-to-pay): from nothing to a paid call on every rail (x402 on each listed chain, MPP over Tempo, EVM or card, proof-of-work): what you need, the 402 flow, a snippet, the receipt, and what happens to the money when a call fails
${lightningPageOffered() ? `- [Pay in bitcoin over Lightning](${baseUrl}${LIGHTNING_PAGE_PATH}): our own tools paid in sats over Lightning, paid before the tool runs: the price floor, the routes it is not offered on, a client per wire and how a failed run is claimed back in sats
` : ""}- [Memory](${baseUrl}/memory): wallet-keyed memory for agents (memory.read, memory.write and the rest of the memory tools): how to call it, whose namespace it is and how long it is kept
- [Speech](${baseUrl}/speech): the model-backed speech tools (text-to-speech tiers, transcription with speaker labels, the OpenAI-shaped wires) with voices, formats, caps and the fallback chain read from the tools themselves
- [Learn](${baseUrl}/learn): explainers with real headers - [x402](${baseUrl}/learn/x402), [HTTP 402](${baseUrl}/learn/http-402), [MPP](${baseUrl}/learn/mpp), [agent payments](${baseUrl}/learn/agent-payments), [pay-per-call APIs](${baseUrl}/learn/pay-per-call-api), [payments over MCP](${baseUrl}/learn/mcp-payments)
- [Integrations](${baseUrl}/integrations): one page per published package (framework adapters, MCP server, buyer SDK, tollbooth, OpenClaw provider) with install line, example and payment modes
- [llms-full.txt](${baseUrl}/llms-full.txt): this file plus every catalog route (slug, method, route, price, one-line description) and the learn summaries
${isHostedService(baseUrl) ? `- [Maintainer](${REPO_URL}): Havok Holdings LLC, help@agent402.tools
` : `- [Software](${REPO_URL}): the open source Agent402 software this server runs (AGPL-3.0-or-later)
`}- [Ownership and licensing](${REPO_URL}#ownership-and-licensing): ${!isHostedService(baseUrl) ? "who owns the code and how it is licensed: server AGPL-3.0-or-later, published packages MIT" : `${LEGAL_ENTITY_SENTENCE} owns the code in this repository except a small number of lines (short pieces of function logic, seed URLs, a badge line, punctuation) contributed earlier under AGPL-3.0 or MIT, whose authors keep their copyright; server AGPL-3.0-or-later, published packages MIT; a commercial license to the code at help@agent402.tools; outside contributions carry a DCO sign-off and the contributor license agreement (CLA.md), which covers new and earlier contributions`}
`;
}

// The MPP rails the llms.txt summary names, from the live MPP config: the EVM
// rails by chain with each rail's coin (chains sharing a coin grouped, e.g.
// "Base/Celo (USDC)"), then Tempo with its configured currencies, and nothing
// while no MPP method is offered. Takes the summary (tests pass their own).
export function mppRailsProse(m = mppMethodsSummary()) {
  const orList = (xs) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
  const parts = [];
  if (m.evm?.rails?.length) {
    const byAsset = new Map();
    for (const r of m.evm.rails) byAsset.set(r.asset, [...(byAsset.get(r.asset) || []), r.chain]);
    for (const [asset, chains] of byAsset) parts.push(`${chains.join("/")} (${asset})`);
  }
  if (m.tempo?.currencies?.length) parts.push(`Tempo (${orList(m.tempo.currencies.map((c) => c.label))}, native)`);
  return parts.length ? `, or MPP on ${parts.join(" or ")}` : "";
}

/** The most characters a machine surface's clause keeps in /llms.txt. */
export const SURFACE_CLAUSE_MAX = 120;
/** A surface line's description cut to its first clause for /llms.txt: up to
 *  the first " - ", "; " or ". ", then, while still past SURFACE_CLAUSE_MAX,
 *  before the first parenthesis, then at the last comma inside the bound. A
 *  cut that leaves a code span or a parenthesis open ends before it. */
export function surfaceClause(text) {
  let s = String(text || "").trim();
  const cutAt = (re) => { const i = s.search(re); if (i > 0) s = s.slice(0, i); };
  cutAt(/ - |; |\. /);
  if (s.length > SURFACE_CLAUSE_MAX) cutAt(/ \(/);
  if (s.length > SURFACE_CLAUSE_MAX) { const i = s.lastIndexOf(", ", SURFACE_CLAUSE_MAX); s = i > 0 ? s.slice(0, i) : s.slice(0, s.lastIndexOf(" ", SURFACE_CLAUSE_MAX)); }
  const open = (s.match(/`/g) || []).length % 2 === 1 || (s.match(/\(/g) || []).length !== (s.match(/\)/g) || []).length;
  if (open) cutAt(/ ?[`(]/);
  return s.replace(/[\s.,;:]+$/, "");
}

/** /llms.txt: the short index an agent reads first (at most 15,000 bytes with
 *  every switch on, scripts/test-front-door.js; the deploy gate is 16,384). Its title,
 *  summary line and sections are taken from the full text, so they never drift;
 *  the skill-pack and per-category tool lists sit in /llms-full.txt. */
/** Where the MCP tool sellers.list is listed, as a reader can act on it: the
 *  npm server lists it for a wallet key (mcp/index.js SHOW_ROUTER); the hosted
 *  connector lists it only while this server's own switch is on
 *  (src/mcp-http.js), which is the operator's setting and never a caller's,
 *  so the sentence names the state and not the variable. */
export function sellersListWhere(env = process.env) {
  return env.AGENT402_SHOW_ROUTER === "1"
    ? "listed on the hosted connector, and by the npm server when a wallet key is set"
    : "listed by the npm server when a wallet key is set";
}

/** The task table (src/task-table.js) under the lead, with a blank line on
 *  each side; one blank line when the catalog serves none of its rows. */
function taskTableBlock(catalog) {
  const t = taskTableMarkdown(catalog);
  return t ? `\n${t}\n` : "";
}

export function llmsTxt(baseUrl, catalog) {
  const full = llmsFullBody(baseUrl, catalog).split("\n");
  const title = full[0];
  // The short index says each fact once: the explainer link is in the paragraph
  // under the summary, /api/pricing in the machine surfaces, access (no account or key, the
  // quote in the 402, what proof-of-work skips) in the front door's lines, the
  // card method in the MPP methods, and the per-request quote and the metered
  // routes in the metered section below. /llms-full.txt keeps the summary whole.
  const summary = full.find((l) => l.startsWith("> "))
    // The short index opens with the front door's lead alone; the layer
    // sentence and the full price sentence are in /llms-full.txt's summary
    // (every price is in /api/pricing and quoted in the 402).
    .replace(` ${leadSentence({ mpp: mppMethodsSummary().enabled, receipts: receiptsServed() })}`, "")
    .replace(" The applied layer of Agentic Finance (explainer: /agentic-finance).", "")
    .replace(cardPaySentence(baseUrl, { source: OWN_SURFACE_SOURCES.llmsTxt }) || "\u0000", cardPaySentence(baseUrl, { short: true, source: OWN_SURFACE_SOURCES.llmsTxt }))
    // The task table's last row names /api/find for every other tool, so the summary does not say it again.
    .replace(" Then the rest via `/api/find`: deterministic utilities, metered model tiers and report products (model-backed).", "")
    // The 402 is paid by whichever credential the caller holds: the card path is named above.
    .replace(", and settle from your own wallet - ", ", and pay it - ")
    .replace(/, or by \*\*card\*\* on premium tools >= \$[\d.]+ \(a card payment token over MPP's `stripe` charge method - no wallet, no stablecoin\)/, "")
    .replace(" (CPU) and skip the wallet entirely.", ".")
    .replace(" (x402 PAYMENT-REQUIRED and MPP WWW-Authenticate: Payment)", "")
    .replace(` ${noSignupSentence("No human, no signup, no API key: the payment is the identity.")}`, "")
    .replace(" (the metered gateway quotes each request from its body)", "")
    .replace(/ Per-call prices from .*$/, ` Most tools ${TYPICAL_PRICE_RANGE.text} a call.`);
  // Settlement chains: the fields /api/pricing lists for the chain prices
  // are named in /llms-full.txt; an adapter keeps the clause before its first
  // colon, without a leading "with" (each package page says the rest); the
  // host guide link keeps its
  // list and shortlinks in the guide.
  const shortChains = (text) => text.replace(/(\nPrices by chain: [^\n]*?\.) \/api\/pricing lists [^\n]*\./, "$1").replace(" (the settlement premium its 402 carries)", "");
  // The short index keeps each package's npm link (scripts/test-llms-packages.js)
  // and drops the rest of its line.
  const shortAdapters = (text) => {
    const lines = text.split("\n").map((l) => l.replace(/^(- \[[^\]]+\]\([^)\s]+\)): ([^:]+): .+$/, "$1: $2").replace(/^(- \[[^\]]+\]\([^)\s]+\)): with (?:the )?/, "$1: ").replace(/^(- \[[^\]]+\]\([^)\s]+\): [^(]+?) \([^)]*\)$/, "$1"));
    return lines.join("\n");
  };
  // The npm server's own Claude Code line and its init clause are in /llms-full.txt (the hosted one-liner above stays).
  const shortHosts = (text) => text.split(payerLlmsTail(baseUrl)).join("").replace(/flagship-first remote MCP \([^)]*\)\. Install one-liners:/, `flagship tools, catalog.find, catalog.call. If tool names can't have dots: \`/mcp?tool_names=${PLAIN_TOOL_NAMES_VALUE}\`. Install:`).replace(/\n {2}- An app that refuses a dot in a tool name: [^\n]*/, "").replace("optional `AGENT_KEY` for USDC via x402 or", "optional `AGENT_KEY` for x402 or").replace(/Every host, verified config blocks \((?:[^()]|\([^()]*\))*\): /, "Every host: ").replace(/ Shortlinks: agent402\.sh\/claude(?:, \/\w+)*\./, "").replace(": prompts to copy, each with the tool it runs and its price", "").replace(/(\(https:\/\/www\.npmjs\.com\/package\/agent402-mcp\)[^\n]*\)\.) Claude Code: `[^`\n]*`/, "$1").replace("(https://www.npmjs.com/package/agent402-mcp): npm MCP server with payment underneath (", "(https://www.npmjs.com/package/agent402-mcp): npm MCP server (").replace(/(agent402-mcp@[\d.]+`); `init` sets up [^;]+; /, "$1; ").replace(`[/guides/agent-hosts](${baseUrl}/guides/agent-hosts). Install script:`, "/guides/agent-hosts. Script:");
  const platformLinks = new Set(listedPlatformIntegrations().map((p) => `- [${p.name}](${baseUrl}/integrations/${p.slug})`));
  const shortPlatforms = (text) => text.split("\n").map((l) => { const head = l.slice(0, l.indexOf("): ") + 1); return platformLinks.has(head) ? head : l; }).join("\n");
  // The optional reading list lives in /llms-full.txt; the short index stays under 15 KB.
  // The model gateway follows the tools: the short index leads with the catalog.
  // The machine surfaces and the chain pages link each page as a path on the
  // Base URL line (this file's own origin), so those lists do not repeat the
  // origin on every line; /llms-full.txt keeps every link whole.
  const onBase = (text) => text.split(`](${baseUrl}/`).join("](/");
  const keep = ["Key machine surfaces", "Connect via MCP", "Framework adapters (zero-dependency npm)", "Settlement chains", "Call a model (metered, the default)"];
  // Key machine surfaces: the short index names each surface in one clause
  // and /llms-full.txt keeps every line whole. An entry below is that
  // surface's own brief; any other line keeps its first clause
  // (surfaceClause), so a surface added later stays short here too.
  const brief = [
    // The request board's line keeps its label rule in the short form (it is in the list only while the board is on).
    [`- [${BOARD_FEED_PATH}](`, `- [${BOARD_FEED_PATH}](${baseUrl}${BOARD_FEED_PATH}): ${BOARD_LLMS_SHORT}`],
    // The short form keeps what the page is (computed figures, not a series) and its source's credit.
    [`- [/crypto-history-stats-api](`, `- [/crypto-history-stats-api](${baseUrl}/crypto-history-stats-api): a coin's history as statistics, not a price series. Powered by CoinGecko (https://www.coingecko.com/en/api)`],
    [`- [/tools/{slug}.md](`, `- [/tools/{slug}.md](${baseUrl}/tools.md): tool, guide, docs, /sell and /how-to-pay pages; or \`Accept: text/markdown\``],
    // The guide keeps what is paid and how.
    [`- [/guides/agent-to-agent-payments](`, `- [/guides/agent-to-agent-payments](${baseUrl}/guides/agent-to-agent-payments): one agent paying another's endpoint over x402`],
    [`- [/api/find](`, `- [/api/find](${baseUrl}/api/find): tools for a task, also at \`/.well-known/search\` (GET or QUERY)`],
    // Each depth's price stays here (from the decide configuration), and so
    // does the execute route's payment sentence: it is paid from a wallet only
    // (scripts/test-third-party-routes.js).
    [`- [/api/decide](`, (line) => {
      const depth = (line.match(/ Depth quick \$[\d.]+ \/ plan \$[\d.]+ \/ full \$[\d.]+\./) || [""])[0];
      const execute = (line.match(/ The fee returns as a [^.]*`POST \/api\/decide\/execute`, which runs the plan [^.]*\./) || [""])[0];
      return `- [/api/decide](${baseUrl}/api/decide): a paid decision: a call-ready plan for a job over this catalog and outside x402 sellers${depth ? `.${depth.replace(/\.$/, "")}` : ""}${execute ? `.${execute.replace("(it buys from outside sellers with our wallet, so a prepaid", "(a prepaid").replace(/; third-party steps at [^)]*\)\.$/, ").")}` : ""}`;
    }],
    // The tier prices stay here (each tier's route and price, from the catalog).
    [`- [/api/route/execute](`, (line) => {
      const tiers = (line.match(/ Proportional tiers: .* naming the tier that fits/) || [""])[0];
      return `- [/api/route/execute](${baseUrl}/api/route/execute): buys from a proven seller, with a receipt${tiers ? `.${tiers.replace(" - an over-cap task gets a self-correcting 409 naming the tier that fits", "; a 409 names the tier that fits")}` : ""}`;
    }],
    // The counting method, the filters and the SDK and MCP readers are in /llms-full.txt.
    [`- [/api/leaderboard](`, `- [/api/leaderboard](${baseUrl}/api/leaderboard): sellers by Base USDC settled; SDK \`topSellers()\`, MCP \`sellers.list\` (${sellersListWhere()})`],
    // Its message shapes are in /llms-full.txt and /docs/A2A.
    [`- [/.well-known/agent-card.json](`, `- [/.well-known/agent-card.json](${baseUrl}/.well-known/agent-card.json): A2A ${A2A_VERSION} at \`POST ${A2A_PATH}\``],
  ];
  // Surfaces the short index names by link alone (their clause is in
  // /llms-full.txt), so it keeps the task table and every npm package link
  // under its 15 KB budget.
  const LINK_ONLY = [
    "- [/pay-per-call-api](",
    "- [/paid-mcp-tools](",
    "- [/ai-chat](",
    "- [/markets](",
    "- [/images-and-video](",
    "- [/weather](",
    "- [/api/search](",
    "- [/api/answer](",
    "- [/api/x402-stats](",
    "- [/api/route](",
    "- [/openapi.json](",
    "- [/api/wishes](",
    "- [/api/scorecard](",
    "- [/mcp/server-card](",
    "- [/.well-known/agent-registration.json](",
    "- [/insider-trades-api](",
    "- [/api/mpp-leaderboard](",
    "- [/api/refunds](",
    `- [${PAYEE_SCREEN_PATH}](`,
    `- [${SPEND_STATEMENT_PATH}](`,
    "- [/api/reputation](",
    "- [/api/reliability](",
    "- [/api/mpp-index](",
    "- [/guides/verify-signed-receipts](",
    "- [/docs/scripts](",
    "- [/guides/pay-for-an-api-without-signing-up](",
    "- [/agents.md](",
    "- [/SKILL.md](",
    "- [/terms](",
    "- [/guides](",
    "- [/api/search-news](",
    "- [/health](",
    "- [/.well-known/x402](",
    "- [/api/index](",
    "- [/api/pricing](",
  ];
  const REQUEST_ONLY = ["- `GET /api/refunds?tx=<transaction>`: ", "- `GET /api/reputation?seller=<host>`: "];
  const surfaceBrief = (line) => {
    if (LINK_ONLY.some((prefix) => line.startsWith(prefix))) return line.slice(0, line.indexOf("): ") + 1) || line;
    // A surface named by its request (code-marked: its address answers 400
    // when followed bare) keeps the request alone here, like a link-only line.
    if (REQUEST_ONLY.some((prefix) => line.startsWith(prefix))) return line.slice(0, line.indexOf("`: ") + 1) || line;
    const hit = brief.find(([prefix]) => line.startsWith(prefix));
    if (hit) return typeof hit[1] === "function" ? hit[1](line) : hit[1];
    const m = line.match(/^(- \[[^\]]+\]\([^)\s]+\)): (.+)$/);
    return m ? `${m[1]}: ${surfaceClause(m[2])}` : line;
  };
  const sections = keep.map((name) => {
    const start = full.indexOf(`## ${name}`);
    if (start < 0) return "";
    let end = start + 1;
    while (end < full.length && !full[end].startsWith("## ")) end += 1;
    // What the gateway does (one list sentence), how the quote is estimated and
    // how long a call usually takes are in /llms-full.txt; the short index keeps
    // the routes, the model-backed marking, the settlement bound and the timeout.
    if (name === "Call a model (metered, the default)") return full.slice(start, end).join("\n")
      .replace(" (OpenAI chat, Anthropic Messages and OpenAI Responses wires)", "")
      .replace(` ${gatewayProductSentence({ receipts: receiptsServed() })}`, "")
      .replace(" (the input estimated from its tokens with headroom, plus your `max_tokens`, at the model's list price plus a fee)", "")
      .replace(", a few seconds on most calls,", ",")
      .replace(" the answer is generated and the payment settled before the response is sent, and a client that disconnects after the payment settles is charged without the answer (the charge is recorded as owed and reviewed for a refund)", " the payment settles before the answer is sent, and a client that disconnects after that is charged without the answer (recorded as owed, reviewed for a refund)")
      .replace(", no key and no account,", ",")
      .replace(": an `exact` payer pays the quote, an `upto` payer (where the 402 offers it) pays what the answer used plus the quote's fixed part, a credits key what it used; a card payment adds the processor fee.", "; a card payment adds the processor fee.")
      .replace("Flat tiers stay as the predictable-price option: one price", "Flat tiers: one price")
      .replace(/\n# unpaid: HTTP 402 quoting this body[^\n]*/, "")
      .trimEnd();
    // Tempo and Lightning are links here; their currencies and wires are in the MPP method line and on their pages.
    if (name === "Settlement chains") return onBase(shortChains(full.slice(start, end).join("\n").trimEnd())).replace(/^(- \[Lightning\]\(\/lightning\)): [^\n]*$/m, "$1").replace(/^(- \[Tempo\]\(\/tempo\)): [^\n]*$/m, "$1");
    if (name === "Framework adapters (zero-dependency npm)") return shortAdapters(full.slice(start, end).join("\n").trimEnd());
    // A platform page keeps its link here; its setup clause is in /llms-full.txt.
    // The Grok Build block is on the agent-hosts guide; the section's own pages
    // (platform pages too) are paths on the Base URL.
    // The Start here line names Grok Build alone: the platform link below it
    // carries the former name, and /llms-full.txt keeps both on this line.
    if (name === "Connect via MCP") return shortPlatforms(shortHosts(full.slice(start, end).join("\n").trimEnd())).replace(/^(- \[Start here\]\([^)\n]*\): [^\n]*Grok Build) \(formerly Cursor\)/m, "$1").split("\n").filter((l) => !/^\s+- Grok Build \(formerly Cursor\): /.test(l)).map(onBase).join("\n");
    if (name !== "Key machine surfaces") return full.slice(start, end).join("\n").trimEnd();
    // The seller pages close the section as one line after the list (the list
    // itself mirrors /llms-full.txt's); its "Sell to agents" section says what
    // each does and gives the register routes.
    return [full[start], "In full in /llms-full.txt", ...full.slice(start + 1, end).map((l) => onBase(surfaceBrief(l))).filter((l) => l.trim()), `/api/find: ${searchNotice()}`, `Sell to agents: /sell (POST /api/index/check, /register, /owner-choice to remove), /tollbooth${((l) => (l ? `. ${l}` : ""))(sellerAdMentionText("", process.env, { short: true }))}`].join("\n").trimEnd();
  }).filter(Boolean);
  const identity = `## Identity and receiving wallet
- Receiving wallet: ${isHostedService(baseUrl) ? "agent402.base.eth on Base, verifiable on Basescan" : "the address /.well-known/x402 lists as payTo, set by this server's operator"}. Every stablecoin call settles to the payTo its 402 names.
- Identity-bound tools (${identityBoundListOf(catalog)}): keyed on the signed EVM payer; EVM exact only, never on Tempo or credits.
- Replays: a signed payment re-sent (same nonce, route and body) inside the replay window (answers up to ${IDEM_MAX_BODY_LABEL}) gets its first answer and is not settled again (except identity-bound, lasting-effect and streamed calls).` + (sanctionsGeoBlockEnabled() ? "\n- Regions: a request from a region this service does not serve is answered `451` (reason `unavailable_in_region`), as is a paid one whose region cannot be read (`location_unreadable`); nothing is charged, no push transfer claimed." : "");

  // The llms.txt order (the llms.txt spec: title, summary blockquote, then
  // plain paragraphs before the first H2): the base URL and the full-text
  // pointer, then the front door's three lines under the first H2
  // (src/front-door.js: the first call and its price, access, when to use
  // it); rails and wire detail follow unchanged.
  return `${title}

${summary}
${taskTableBlock(catalog)}
Base URL: ${baseUrl} (every path below is on it)

The full text, every pack and tool: /llms-full.txt. Glossary: /glossary. Agentic Finance: /agentic-finance.${guideText(` x402 and MPP explained, for people: ${GUIDE_SITE}`)}

${[
    // The Tempo currencies are named in the MPP methods line just below; the
    // returning-wallet clause points at /pricing, which names its two headers.
    frontDoorMarkdown(catalog, baseUrl).replace(" (Tempo settles in its own stablecoins)", "").replace(returningWalletClause() || "\u0000", returningWalletClause({ short: true })),
    // The methods sentence is the helper's own short form, word for word
    // (scripts/test-mpp-discovery-parity.js); how Tempo and evm settle, the
    // Lightning refund claim's fields and the withheld challenge's header
    // are in /llms-full.txt.
    mppMethodsProse({ short: true }),
    mppMethodsSummary().enabled ? mppOfferGateSentence().replace(", with no `WWW-Authenticate: Payment` challenge,", ",").replace(" or an `Accept-Payment` header naming an MPP method", "") : "",
    visaCliMppSentence(),
    // The block's first line; its routes and their catalog prices are in
    // /llms-full.txt and /openapi.json.
    mppFlagshipLlmsBlock(catalog, { compact: true }).split("\n")[0].replace(" Prices are the catalog's; what each answers is in /llms-full.txt, and the list is marked", " Marked").replace(": a good first call for a new MPP client.", ": a first call for a new MPP client."),
    // The deposit options and signed offers keep what each is and where to
    // start; /llms-full.txt keeps each paragraph whole.
    gatewayNanopaymentsLine({ short: true }),
    paymentChannelsLine({ short: true }),
    mppSessionsLine(baseUrl, { short: true }),
    signedOffersLine(baseUrl, { short: true }),
    // Nothing about own keys while no tool takes one (the switch on with no tool advertises nothing).
    upstreamKeyAnyTool() ? upstreamKeyBrief(catalog) : "",
    // The AWS line keeps what it is and where to start (the guide is a path on the Base URL).
    // The heading names the bill, so the sentence does not repeat it.
    awsPresence() ? `**${AWS_BILL_HEADING}.** Agent402 tools sold in AWS Marketplace, paid per call through Amazon Bedrock AgentCore Payments. Guide: ${awsPresence().guidePath}.` : "",
    // Ads in tool search (src/sponsored-listing.js): only while the switch is on.
    sponsoredLlmsParagraph(baseUrl, process.env, { short: true }),
    // The one-time Buy USDC link (src/onramp-offer.js): only while its route is on.
    buyUsdcLlmsLine(baseUrl, { short: true }),
    ...sections,
    identity,
  ].map((b) => String(b || "").replace(/^\n+|\n+$/g, "")).filter(Boolean).join("\n\n")}
`;
}

/** /llms-full.txt: /llms.txt plus the WHOLE catalog, one line per route
 *  (slug, method + path, price, first sentence of the description), and the
 *  /learn summaries. Generated from the live catalog on each request, so a new
 *  or retired tool shows up or drops out with no edit here. */
export function llmsFullTxt(baseUrl, catalog) {
  const tools = toolList(catalog).slice().sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  const firstSentence = (d) => {
    const t = String(d || "").replace(/\s+/g, " ").trim();
    const m = t.match(/^(.{20,240}?[.!?])(\s|$)/);
    return m ? m[1] : t.slice(0, 240);
  };
  // A route quoted by a stated formula carries it after the sentence, so the
  // line prices the call whatever the description's first sentence says.
  const catalogLines = tools.map((t) => `- ${t.slug} | ${t.method} ${t.path} | ${t.price ? priceOfLine(t) : "see /api/pricing"} | ${firstSentence(t.description)}${t.quoteRange && t.quoteFormula ? ` The quote is ${t.quoteFormula}.` : ""}`).join("\n");
  const learnLines = LEARN.map((l) => `- [${l.term}](${baseUrl}/learn/${l.slug}): ${l.summary}`).join("\n");
  return `${llmsFullBody(baseUrl, catalog)}
## Verify a paid call

- Receipt: a settled x402 answer carries \`PAYMENT-RESPONSE\`, base64 JSON with \`success\`, \`transaction\`, \`network\` and \`payer\`; an MPP answer carries \`Payment-Receipt\`, whose \`reference\` names the payment.
- Settlement: look \`transaction\` up on \`network\`: a stablecoin transfer from \`payer\` to the \`payTo\` the 402 named (also listed in ${baseUrl}/.well-known/x402). A batched payment names its batch transfer instead.
- Delivery: sha256 the exact bytes received. \`POST /api/attest\` with the transaction, paid from the same EVM wallet, records that digest beside the payment in an attestation on Base; \`POST /api/receipts\` returns the paying wallet's settled calls with each transaction and response digest.
- Rail rules: ${baseUrl}${CONFORMANCE_PATH}, the row whose \`id\` names the rail and network paid on: \`receipt\`, \`settleAfterAnswer\`, \`idempotencyKey\`, \`replayGuard\` and \`refundOnChargedFailure\`. ${receiptsServed() ? `Where \`signedReceipt\` reads true, the answer also carries \`${RECEIPT_HEADER}\`, a compact JWS (EdDSA) this server signs over the route, the request digest, the answer's sha256, the price, the rail, the payer, the address paid and the settlement, after settlement; a streamed answer ends with a \`: ${RECEIPT_SSE_COMMENT} <receipt>\` server-sent comment line (event-stream parsers skip it) over every byte streamed before it (an \`${RECEIPT_HEADER}\` trailer too with \`TE: trailers\`); every streamed paid answer's head names \`${RECEIPT_URL_HEADER}\`, and \`GET ${RECEIPT_FETCH_PATH}/<token>\` with the token that header names (free, for ${RECEIPT_FETCH_DAYS} days) answers the same receipt once the answer finished, so a client that reads neither still gets it; a credits call's receipt names the key's id and its debit, a card-bought report's receipt is on its page and in its email, a monitor subscription gets one per paid period (the first and every renewal) with its period statement on its confirmation page or status link and in its monitor emails, and a paid MCP result carries it in \`_meta["tools.agent402/receipt"]\` (a streamed one names its address in \`_meta["tools.agent402/receipt-url"]\`); keys at ${baseUrl}${RECEIPT_KEYS_PATH}, free check at \`POST ${RECEIPT_VERIFY_PATH}\`.` : "\`signedReceipt\` reads false on every paid rail: the receipt is the settlement's own record."}
- Audit report: \`POST /api/audit-report\`, paid from the wallet it covers, returns that wallet's paid calls over a window of up to a year (time, tool, route, amount, rail, network, settlement, request and response digests${receiptsServed() ? ", and each call's signed receipt" : ""}) with totals by tool and by day, as JSON or CSV${receiptsServed() ? `, plus a summary receipt over the report that \`POST ${RECEIPT_VERIFY_PATH}\` checks` : ""}.
${receiptsServed() ? `- Offline: the zero-dependency npm package \`agent402-receipt-verify\` checks a receipt with no call here: \`npx agent402-receipt-verify pin\` once, then \`npx agent402-receipt-verify check "<receipt>" --keys agent402-receipt-keys.json --body answer.json\`.
` : ""}- Outside sellers: \`GET /api/index?seller=<host>\` gives a seller's crawl history, the live probe of its paywall and the router's verdict on paying it.
- Seller reputation: \`GET /api/reputation?seller=<host>\` gives one outside seller's reputation as this server measured it over 30 days: manifest and 402 uptime, responsiveness, the live 402 price against the listed price, delivery (measured from purchases Agent402's router made for buyers), and age, as a free summary: a \`verdict\` and one word per metric (\`high\`, \`medium\`, \`low\`, or \`not-enough-data\` below its minimum sample), with no score; each metric says how many readings it holds and how many it needs (\`readings\`, \`readingsNeeded\`, \`moreNeeded\`, \`state\`), delivery without a count. The paid detail at \`GET /api/seller-reputation?seller=<host>\` carries each metric's score, sample size and method, the paywall latency in buckets, each route's outcome and the day-by-day history. Neither counts payments or buyers. A day on which our own crawl cycle failed broadly on our side is left out of the crawl and paywall metrics and named under \`measurementIssue\` ("measurement issue on our side"). A seller asks for a fresh measurement with \`POST /api/reputation/recheck?seller=<host>\` (free; one accepted request per seller every 6 hours, a repeat answers the one scheduled; 202 with \`crawlBy\` and \`recordBy\`); the record shows \`lastRecheckedAt\`. Corrections: help@agent402.tools.
- Router benchmarks: ${baseUrl}/api/router-benchmarks gives the same 30-day measurements in aggregate: the share of the router's recorded purchases a seller answered 200 after payment, and the uptime, responsiveness and price-match scores of the sellers the router bought from beside the indexed sellers it did not buy from. No seller is named, and a statistic is published only when at least five sellers are scored on it.
- Walkthrough: ${baseUrl}/trust#verify

## Learn (summaries)

${learnLines}

## Full catalog

Every priced route on ${baseUrl}, one per line: slug | method and path | price per call | description. Input and output schemas for each are in ${baseUrl}/openapi-full.json; a call without payment answers HTTP 402 with the same price in its headers.

${catalogLines}
`;
}
