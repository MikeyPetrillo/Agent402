// The site's own pages: legal, company, trust and help pages, the payment
// explainers, sample and public reports, the refund lookup, the proof and
// scorecard pages, integrations, the explainers and the pricing page.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { slowDownText, waitInWords } from "../wait-words.js";
import { isHostedService } from "../operator-identity.js";
import { operatorNoticePage } from "../operator-pages.js";
import express from "express";
import { registerConvertedPage } from "../page-markdown.js";
import { accessibilityPage } from "../accessibility-page.js";
import { AGENTCORE_SLUG, agentcorePage } from "../agentcore-page.js";
import { agenticFinancePage } from "../agentic-finance.js";
import { withReportAiMark } from "../ai-generated.js";
import { aifiCardSvg } from "../aifi-card.js";
import { companyPage } from "../company.js";
import { consentRegionRoute } from "../consent-region.js";
import { contained } from "../contained-turn.js";
import { crawlerPage } from "../crawler-page.js";
import { decidePage } from "../decide-page.js";
import { dpaPage } from "../dpa.js";
import { ALERT_KIND_FOR_REPORT_KIND, alertFormHtml } from "../free-alerts.js";
import { glossaryPage } from "../glossary.js";
import { guideTitles } from "../guides.js";
import { REFUNDS_PATH, SUPPORT_PATH, refundsPage, supportPage } from "../help-pages.js";
import { howToPayPage } from "../how-to-pay.js";
import { HUMAN_PRODUCTS, readPublicReportFresh, reportHeadline } from "../human-checkout.js";
import { reportDeliveryPage } from "../human-reports-page.js";
import { integrationPage } from "../integration-pages.js";
import { getLeaderboardSnapshot } from "../leaderboard.js";
import { learnIndex, learnPage } from "../learn.js";
import { LIGHTNING_PAGE_PATH, lightningPage } from "../lightning-page.js";
import { HOME_CRUMB, breadcrumbLd, esc, setDecideLive } from "../ledger-chrome.js";
import { ledgerIntegrationsPage } from "../ledger-integrations.js";
import { ledgerPricingPage } from "../ledger-pricing.js";
import { MANAGED_AGENTS_SLUG, managedAgentsListed, managedAgentsPage } from "../managed-agents-page.js";
import { CODING_HARNESS_SLUGS, codingHarnessPage } from "../coding-harness-pages.js";
import { GROK_BUILD_SLUG, GROK_BUILD_FORMER_PATH, grokBuildPage } from "../grok-build-page.js";
import { marketsPage } from "../markets.js";
import { AI_CHAT_PATH, IMAGES_VIDEO_PATH, aiChatPage, imagesVideoPage } from "../focus-products.js";
import { MEMORY_PAGE_PATH, memoryPage } from "../memory-page.js";
import { faqPage } from "../pages.js";
import { pressPage } from "../press-page.js";
import { privacyPage } from "../privacy.js";
import { proofPage } from "../proof.js";
import { publicNetworks, capDroppedSentence } from "../public-networks.js";
import { quickstartPage } from "../quickstart.js";
import { createLimiter as createRateLimiter, limitedWithRetryAfter, retryAfterSecondsOf } from "../rate-limit.js";
import { RECIPES_PATH, recipesPage } from "../recipes-page.js";
import { refundByEvidenceFresh } from "../refund-ledger.js";
import { refundLookup, refundAnswerHtml } from "../refund-lookup.js";
import { refundTermsFullDocumentCached } from "../refund-terms-doc.js";
import { markWarming } from "../request-timing.js";
import { buyerScorecardAsync, firstRecordedTs, proofFeed, salesLedgerReady } from "../sales-ledger.js";
import { midSentence, sampleJson, sampleMeta } from "../sample-reports.js";
import { SCORECARD_MIN_GROUP, SCORECARD_MONTHS, SCORECARD_SAMPLES, createScorecard, sampleOk as scorecardSampleOk, scorecardBody, scorecardNetworkKey, scorecardPage, scorecardPublishesTx } from "../scorecard.js";
import { securityPage } from "../security-page.js";
import { listedBadges, listedPage, LISTED_PATH } from "../listed-page.js";
import { mountShortlinks } from "../shortlinks.js";
import { siteOrgRef } from "../site-org.js";
import { speechPage } from "../speech-page.js";
import { START_PATH, startPage } from "../start-page.js";
import { getStats } from "../stats.js";
import { termsPage } from "../terms.js";
import { rasterizeSvg } from "../tools/render.js";
import { repoTraffic, transparencyPage } from "../transparency.js";
import { trustPage } from "../trust-page.js";
import { weatherPage, WEATHER_PATH } from "../weather-page.js";
import { TEMPO_PAGE_PATH, tempoPage } from "../tempo-page.js";
import { ALERTS_PAGE_PATH, alertsPage } from "../alerts-page.js";
import { whatIsMppPage } from "../what-is-mpp.js";
import { whatIsX402Page } from "../what-is-x402.js";
import { x402101Page } from "../x402-101.js";
import { x402TestPage } from "../x402-test-page.js";

export function registerSitePages(app, ctx) {
const { BASE_URL, CATALOG, FREE_MODE, NETWORK, TOOL_PRICES, UNPAID_QUOTE_BUDGET, WALLET_ADDRESS, WALLET_ENS, clientIp, htmlCache, memoSurface, notFoundPage, operatorView, sessionReadLimiter, standingFigures } = ctx;
// @inline-begin
// Whether this is the hosted service (src/operator-identity.js). Any other
// server keeps the legal, company, security and trust routes alive with a
// short notice that names its own operator (src/operator-pages.js), instead
// of showing the hosted company's documents as if they were its own.
const HOSTED = isHostedService(BASE_URL);
app.get("/privacy", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? privacyPage(BASE_URL) : operatorNoticePage(BASE_URL, "privacy")));
app.get("/dpa", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? dpaPage(BASE_URL) : operatorNoticePage(BASE_URL, "dpa")));
// The consent module asks this when the browser's time zone is not European
// (src/consent-region.js): one bit from the CDN's country header, never cached.
app.get("/api/consent-region", consentRegionRoute);
app.get("/terms", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? termsPage(BASE_URL) : operatorNoticePage(BASE_URL, "terms")));
app.get("/accessibility", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? accessibilityPage(BASE_URL) : operatorNoticePage(BASE_URL, "accessibility")));
app.get("/transparency", async (_req, res) => htmlCache(res, 300, 900).send(transparencyPage(BASE_URL, await repoTraffic().catch(() => null))));
// /contact folded into /company (2026-09-09): one page for who we are and how to reach us.
app.get("/contact", (_req, res) => res.redirect(301, "/company#contact"));
app.get("/quickstart", (_req, res) => htmlCache(res, 300, 900).send(quickstartPage(BASE_URL)));
app.get(START_PATH, (_req, res) => htmlCache(res, 300, 900).send(startPage(BASE_URL, CATALOG)));
app.get(RECIPES_PATH, (_req, res) => htmlCache(res, 300, 900).send(recipesPage(BASE_URL, CATALOG)));
app.get("/what-is-x402", (_req, res) => htmlCache(res, 300, 900).send(whatIsX402Page(BASE_URL, {
  stats: getStats({ wallet: WALLET_ADDRESS, walletName: WALLET_ENS, network: NETWORK, toolCount: Object.keys(CATALOG).length, baseUrl: BASE_URL, prices: TOOL_PRICES }),
  leaderboardSnapshot: getLeaderboardSnapshot(),
})));
app.get("/what-is-mpp", (_req, res) => htmlCache(res, 300, 900).send(whatIsMppPage(BASE_URL, CATALOG)));
// The buyer path per rail (x402, MPP, credits, proof-of-work); prices from the live catalog.
registerConvertedPage(app, { path: "/how-to-pay", baseUrl: BASE_URL, htmlCache, render: () => howToPayPage(BASE_URL, CATALOG, { networks: publicNetworks(), capDropped: capDroppedSentence() }) });
// Paying in bitcoin over Lightning: while every Lightning wire is off the page
// is null and the request goes on to the unknown-path answer (src/lightning-page.js).
app.get(LIGHTNING_PAGE_PATH, (_req, res, next) => { const html = lightningPage(BASE_URL, CATALOG); return html ? htmlCache(res, 300, 900).send(html) : next(); });
// The speech tools; prices and the served routes from the live catalog.
app.get("/speech", (_req, res) => htmlCache(res, 300, 900).send(speechPage(BASE_URL, CATALOG)));
// The weather tools; prices and the served tools from the live catalog.
app.get(WEATHER_PATH, (_req, res) => htmlCache(res, 300, 900).send(weatherPage(BASE_URL, CATALOG)));
// Paying over Tempo: while the MPP tempo method is off the page is null and
// the request goes on to the unknown-path answer (src/tempo-page.js).
app.get(TEMPO_PAGE_PATH, (_req, res, next) => { const html = tempoPage(BASE_URL, CATALOG); return html ? htmlCache(res, 300, 900).send(html) : next(); });
// The alert tools on one page; a tool not listed here has no row, and with
// none listed the request goes on to the unknown-path answer (src/alerts-page.js).
app.get(ALERTS_PAGE_PATH, (_req, res, next) => { const html = alertsPage(BASE_URL, CATALOG); return html ? htmlCache(res, 300, 900).send(html) : next(); });
// The memory tools on one page (src/memory-page.js): prices and tools from the live catalog.
app.get(MEMORY_PAGE_PATH, (_req, res) => htmlCache(res, 300, 900).send(memoryPage(BASE_URL, CATALOG)));
// The category page: Agentic Finance - the moniker the whole surface
// positions under; DefinedTerm + Article + FAQPage structured data.
app.get("/agentic-finance", (_req, res) => htmlCache(res, 300, 900).send(agenticFinancePage(BASE_URL)));
// The home page under the two names a reader types for it, query string kept.
app.get(["/home", "/index.html"], (req, res) => { const q = req.originalUrl.indexOf("?"); res.redirect(301, q >= 0 ? `/?${req.originalUrl.slice(q + 1)}` : "/"); });
app.get("/aifi", (_req, res) => res.redirect(301, "/agentic-finance"));
// /why - the seven first-party differences live in full in the #why section of
// /docs (src/why.js renders it; the home page's #why shows three of them, short).
// Older links and published package READMEs still name /why, so it answers a
// permanent redirect to the full section. The fragment is literal: a browser
// applies it after following the redirect.
app.get("/why", (_req, res) => res.redirect(301, "/docs#why"));
// The conformance front door. The classifier that answers a failing client has
// shipped since August; this is the page that tells anyone it exists.
app.get("/x402-test", (_req, res) => htmlCache(res, 300, 900).send(x402TestPage(BASE_URL)));
// Dev shortlinks (agent402.sh/<word> redirects here path-preserved) + the install script.
mountShortlinks(app, BASE_URL);
app.get("/security", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? securityPage(BASE_URL) : operatorNoticePage(BASE_URL, "security")));
// Where the service is listed: outside directories, registries and marketplaces (src/listed-page.js).
// The badges on it are pictures served from here (src/listed-badges.js), read once shortly after a
// start; until each has been tried the page is kept only briefly, so a copy without them is short-lived.
if (HOSTED) setTimeout(contained("listed-badges-start", () => { void listedBadges.refresh(); }), 5_000).unref?.();
app.get("/listed/badge/:id.svg", (req, res, next) => (HOSTED ? listedBadges.serve(req, res) : next()));
app.get(LISTED_PATH, (_req, res) => htmlCache(res, HOSTED && !listedBadges.settled() ? 30 : 300, 900).send(HOSTED ? listedPage(BASE_URL) : operatorNoticePage(BASE_URL, "listed")));
// /refunds prints the terms' refund clauses from the refund terms document;
// /support lists where each kind of question is answered (src/help-pages.js).
const refundsHtml = (answer = "") => (HOSTED ? refundsPage(BASE_URL, refundTermsFullDocumentCached(BASE_URL, { freeMode: FREE_MODE }), { answer }) : operatorNoticePage(BASE_URL, "refunds", { answer }));
app.get(REFUNDS_PATH, (_req, res) => htmlCache(res, 300, 900).send(refundsHtml()));
// The page's own form posts here and the answer is the page: a post, so the
// transaction is in no address, history entry or page count.
app.post(REFUNDS_PATH, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
  const asked = typeof req.body?.tx === "string" ? req.body.tx.trim() : "";
  const out = asked ? await refundAnswerFor(req, asked) : { status: 400, body: { error: "Enter the payment's transaction hash, signature or id first. It is on the receipt, and on the network's explorer page for the payment." } };
  if (out.status === 429) res.set("Retry-After", String(out.retryAfter));
  res.set("Cache-Control", "no-store").status(out.status).type("html").send(refundsHtml(refundAnswerHtml(out.body, esc)));
});
app.get(SUPPORT_PATH, (_req, res) => htmlCache(res, 300, 900).send(supportPage(BASE_URL)));
app.get("/trust", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? trustPage(BASE_URL) : operatorNoticePage(BASE_URL, "trust")));
app.get("/company", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? companyPage(BASE_URL) : operatorNoticePage(BASE_URL, "company")));
// /company is the entity page, so /about answers there rather than as a second, thinner page.
app.get("/about", (req, res) => { const q = req.originalUrl.indexOf("?"); res.redirect(301, `/company${q >= 0 ? req.originalUrl.slice(q) : ""}`); });
// The press kit and the list of outside listings belong to the hosted company:
// a server run by someone else does not serve them as its own.
app.get("/press", (_req, res) => htmlCache(res, 300, 900).send(HOSTED ? pressPage(BASE_URL) : operatorNoticePage(BASE_URL, "press")));
// Who our crawler is, what it reads, and how to be removed. The crawler's own
// User-Agent points here (src/tools/fetch-guard.js), so an operator who finds
// it in their logs lands on the answer rather than on a source tree.
app.get("/crawler", (_req, res) => htmlCache(res, 300, 900).send(crawlerPage(BASE_URL, { unpaidQuoteBudget: UNPAID_QUOTE_BUDGET })));
// Real sample reports (assets/samples, src/sample-reports.js): the finished
// artifact a buyer gets, readable before paying, indexable, with a buy box.
// Served with or without Stripe: the fixtures are static and the buy box
// simply 503s on a server with no checkout.
// Content negotiation for the report pages: a client that asks for JSON and
// not HTML (an agent) is served the bundle from the matching /api route.
const wantsJson = (req) => { const a = String(req.headers?.accept || "").toLowerCase(); return a.includes("application/json") && !a.includes("text/html"); };
app.get("/reports/sample/:product", (req, res) => {
  const product = String(req.params.product || "");
  const meta = sampleMeta(product, BASE_URL);
  if (!meta) return notFoundPage(res, { what: "Sample report", href: "/reports", label: "All reports" });
  htmlCache(res, 300, 900).send(reportDeliveryPage(product, {
    api: "/api/reports/sample/", baseUrl: BASE_URL, robots: "index, follow, max-image-preview:large",
    // Served already drawn: a reader, a crawler and a page check get the report with no API round trip.
    record: sampleJson(product), note: "",
    title: meta.title, description: meta.description, canonical: meta.canonical, jsonLd: meta.jsonLd,
    // The free alert for the sample's own target (dossier -> filing watch, etc.)
    extraHtml: alertFormHtml({ kind: ALERT_KIND_FOR_REPORT_KIND[sampleJson(product)?.kind], target: sampleJson(product)?.input, source: `/reports/sample/${product}` }),
    extraScripts: '<script src="/js/alert-signup.js"></script>',
  }));
});
// Public reports (buyer's choice, src/human-checkout.js readPublicReport):
// the same viewer, indexable, own title/preview/JSON-LD, buy box for the
// reader's own subject. Served with or without Stripe (files on the volume).
// The JSON has its own URLs (/reports/public/<id>.json and the /api route),
// each one representation per cache key. A JSON answer negotiated on the page
// URL by Accept is marked private: a shared cache that keys on the URL alone
// keeps the page there, never the JSON.
const PUBLIC_REPORT_JSON_RE = /^(.+)\.json$/;
app.get("/reports/public/:publicId", async (req, res, next) => {
  const raw = String(req.params.publicId || "");
  const asFile = PUBLIC_REPORT_JSON_RE.exec(raw);
  if (asFile || wantsJson(req)) {
    if (!asFile) { res.locals.publicReportNegotiated = true; res.vary("Accept"); }
    req.url = `/api/reports/public/${encodeURIComponent(asFile ? asFile[1] : raw)}`;
    return next();
  }
  res.vary("Accept");
  if (limitedWithRetryAfter(res, sessionReadLimiter.check(clientIp(req)))) return res.status(429).type("html").send(`<p>${slowDownText(res)}</p>`);
  res.set("Link", `</reports/public/${encodeURIComponent(raw)}.json>; rel="alternate"; type="application/json"`);
  const r = await readPublicReportFresh(String(req.params.publicId || ""));
  if (!r) return notFoundPage(res, { what: "Public report", href: "/reports", label: "All reports" });
  const canonical = `${BASE_URL}/reports/public/${r.publicId}`;
  const label = HUMAN_PRODUCTS[r.product]?.label || "report";
  const headline = reportHeadline(r, label);
  const description = `A ${midSentence(label)} on "${r.input}" from Agent402, shared by its buyer: ${r.sources.length} cited sources, ${r.tables.length} data tables. Read it free, then get one for your own subject.`;
  htmlCache(res, 300, 900).send(reportDeliveryPage(r.publicId, {
    // Served already drawn, like a sample: a crawler and a reader with no
    // script get the report itself, and the viewer only wires its buttons.
    api: "/api/reports/public/", baseUrl: BASE_URL, robots: "index, follow, max-image-preview:large", waitCopy: "Loading the report.", note: "",
    record: r, title: headline, description, canonical,
    jsonLd: [
      breadcrumbLd(BASE_URL, [HOME_CRUMB, ["Reports", "/reports"], [headline, `/reports/public/${r.publicId}`]]),
      { "@type": "Report", "@id": `${canonical}#report`, headline, name: headline, about: r.input, isAccessibleForFree: true, ...(r.at ? { datePublished: r.at } : {}), author: siteOrgRef(BASE_URL), publisher: siteOrgRef(BASE_URL), mainEntityOfPage: canonical, description: description.slice(0, 300) },
    ],
  }));
});
app.get("/api/reports/public/:publicId", async (req, res) => {
  if (limitedWithRetryAfter(res, sessionReadLimiter.check(clientIp(req)))) return res.status(429).json({ status: "error", error: slowDownText(res) });
  const r = await readPublicReportFresh(String(req.params.publicId || ""));
  if (!r) return res.status(404).json({ status: "not_found" });
  // A report a model wrote carries the AI mark here as on the buyer's own link.
  res.set("Cache-Control", res.locals.publicReportNegotiated ? "private, max-age=300" : "public, max-age=300, stale-while-revalidate=900").json(withReportAiMark(res, r));
});
app.get("/api/reports/sample/:product", (req, res) => {
  const j = sampleJson(String(req.params.product || ""));
  if (!j) return res.status(404).json({ status: "not_found" });
  res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=900").json(withReportAiMark(res, j));
});
// /markets - one-call front door for the keyless market-data tools (prices read from CATALOG).
// One product a page (src/focus-page.js); each one's OpenAPI document is served beside /openapi.json in server.js.
app.get(AI_CHAT_PATH, (_req, res) => htmlCache(res, 300, 900).send(aiChatPage(BASE_URL, CATALOG)));
app.get(IMAGES_VIDEO_PATH, (_req, res) => htmlCache(res, 300, 900).send(imagesVideoPage(BASE_URL, CATALOG)));
app.get("/markets", (_req, res) => htmlCache(res, 300, 900).send(marketsPage(BASE_URL, CATALOG)));
// /decide - the Agent402 Decide page, served only while the decide tools are
// in the catalog (the chrome's nav item and homepage door follow the same flag).
setDecideLive(Boolean(CATALOG["POST /api/decide"]));
app.get("/decide", (req, res, next) => (CATALOG["POST /api/decide"] ? htmlCache(res, 300, 900).send(decidePage(BASE_URL, CATALOG)) : next()));
// Receipts: the metered tier's settled-under-quote proof, aggregates + one
// latest external and one latest internal row with settle tx (no payer).
// Refund lookup (free, src/refund-lookup.js): anyone holding a settlement tx
// asks whether we refunded it and gets our refund tx back. Exact match on one
// hash, same answer shape for "unknown" and "no refund", never the payer or
// the tool bought. Its own limiter bucket: a lookup is one indexed SQLite read,
// so this only stops a spray; it does not ride sessionReadLimiter, which guards
// the routes a paying buyer polls.
const refundLookupLimiter = createRateLimiter("refund-lookup", { perMin: 30, perHour: 300 });
async function refundAnswerFor(req, tx) {
  const rl = refundLookupLimiter.check(clientIp(req));
  if (rl.limited) { const retryAfter = retryAfterSecondsOf(rl.retryAfterSeconds); return { status: 429, retryAfter, body: { error: `Too many refund lookups from this address. Try again in ${waitInWords(retryAfter)}.`, retryAfterSeconds: retryAfter } }; }
  // Another container may have paid this refund moments ago: pull first.
  try { await refundByEvidenceFresh(""); } catch { /* the mirror answers */ }
  try { return { status: 200, body: refundLookup(tx) }; }
  catch (e) { return e?.statusCode === 400 ? { status: 400, body: { error: e.message } } : { status: 500, body: { error: "Refund lookup failed" } }; }
}
async function serveRefundLookup(req, res) {
  res.set("Cache-Control", "no-store");
  const tx = (req.query && typeof req.query.tx === "string" ? req.query.tx : null) ?? (req.body && typeof req.body.tx === "string" ? req.body.tx : "");
  const out = await refundAnswerFor(req, tx);
  if (out.status === 429) res.set("Retry-After", String(out.retryAfter));
  return res.status(out.status).json(out.body);
}
// GET /api/refunds?tx=<payment tx> is the short name of the same lookup (same
// limiter, same answer); it takes no other parameter and never lists rows.
app.get("/api/refunds", serveRefundLookup);
app.get("/api/refunds/lookup", serveRefundLookup);
app.post("/api/refunds/lookup", express.json({ limit: "4kb" }), serveRefundLookup);
app.get("/api/proof", (_req, res) => { res.set("Cache-Control", "public, max-age=60"); res.json(memoSurface("proof:feed", 60_000, () => proofFeed())); });
app.get("/proof", (_req, res) => htmlCache(res, 60, 300).send(proofPage(BASE_URL, memoSurface("proof:feed", 60_000, () => proofFeed()), standingFigures())));
// Buyer scorecard (src/scorecard.js): monthly outside-buyer aggregates from
// the sales ledger, computed on a timer off the request path. The operator
// view also lists the sample settlements (explorer links).
const scorecard = createScorecard({
  compute: async () => {
    await salesLedgerReady();
    const raw = await buyerScorecardAsync({ months: SCORECARD_MONTHS, minGroup: SCORECARD_MIN_GROUP, samples: SCORECARD_SAMPLES, sampleOk: scorecardSampleOk, networkKey: scorecardNetworkKey });
    const first = firstRecordedTs();
    return { raw, asOf: new Date(raw.now).toISOString(), firstRecordedAt: first == null ? null : new Date(first).toISOString() };
  },
});
scorecard.start();
const scorecardOf = (v, operator = false) => scorecardBody(v.raw, { asOf: v.asOf, firstRecordedAt: v.firstRecordedAt, publishTx: operator || scorecardPublishesTx() });
// The scorecard's first computation is still running (it names when to
// retry): a readiness 503, counted as warming. Once a computation has failed
// (e.warming false) the 503 counts as a 5xx.
const scorecardNotYet = (res, e) => {
  if (e?.warming === true) markWarming(res);
  return res.status(503).set("Retry-After", String(e?.retryAfterSeconds || 30));
};
app.get("/api/scorecard", async (req, res) => {
  try {
    const { value } = await scorecard.get();
    const elevated = operatorView(req, res);
    if (!elevated) res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
    res.json(scorecardOf(value, elevated));
  } catch (e) { scorecardNotYet(res, e).json({ error: "The scorecard is not computed yet; retry shortly." }); }
});
app.get("/scorecard", async (_req, res) => {
  try { const { value } = await scorecard.get(); htmlCache(res, 300, 600).send(scorecardPage(BASE_URL, scorecardOf(value))); }
  catch (e) { scorecardNotYet(res, e).type("text").send("The scorecard is not computed yet; retry shortly."); }
});
app.get("/glossary", (_req, res) => htmlCache(res, 300, 900).send(glossaryPage(BASE_URL)));
// x402 & MPP 101 - the presenter-mode walkthrough with the live demo (src/x402-101.js).
app.get("/101", (_req, res) => htmlCache(res, 300, 900).send(x402101Page(BASE_URL, { demoTool: CATALOG["GET /api/uuid"] || null })));
for (const alias of ["/x402-101", "/how-it-works", "/walkthrough"]) app.get(alias, (_req, res) => res.redirect(301, "/101"));
// The Agentic Finance card - og:image of /agentic-finance + /glossary and the
// announcement image (src/aifi-card.js); rasterized once per process like /card.png.
let aifiCardPngCache = null;
app.get("/og/agentic-finance.png", async (_req, res) => {
  try {
    aifiCardPngCache ??= await rasterizeSvg(aifiCardSvg(), { width: 1200, height: 630 });
    res.type("image/png").set("Cache-Control", "public, max-age=86400").send(aifiCardPngCache);
  } catch {
    res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(aifiCardSvg());
  }
});
app.get("/faq", (_req, res) => htmlCache(res, 300, 900).send(faqPage(BASE_URL)));
app.get("/integrations", (_req, res) => htmlCache(res, 300, 900).send(ledgerIntegrationsPage(BASE_URL)));
// Amazon Bedrock AgentCore (src/agentcore-page.js): a platform page, not a package page.
app.get(`/integrations/${AGENTCORE_SLUG}`, (_req, res) => htmlCache(res, 300, 900).send(agentcorePage(BASE_URL, CATALOG)));
// Claude Managed Agents (src/managed-agents-page.js): a platform page, not a package page.
// Unlisted and noindex until MANAGED_AGENTS_PAGE=on (src/platform-integrations.js).
app.get(`/integrations/${MANAGED_AGENTS_SLUG}`, (_req, res) => {
  if (!managedAgentsListed()) res.set("X-Robots-Tag", "noindex");
  htmlCache(res, 300, 900).send(managedAgentsPage(BASE_URL, CATALOG));
});
// Grok Build, formerly Cursor (src/grok-build-page.js): a platform page, the connector and the MCP
// package in its mcp.json. The page's address before the rename answers 301 to it.
app.get(`/integrations/${GROK_BUILD_SLUG}`, (_req, res) => htmlCache(res, 300, 900).send(grokBuildPage(BASE_URL)));
app.get(GROK_BUILD_FORMER_PATH, (_req, res) => res.redirect(301, `/integrations/${GROK_BUILD_SLUG}`));
// Coding agents on the model provider's local proxy (src/coding-harness-pages.js): platform pages.
for (const slug of CODING_HARNESS_SLUGS) {
  app.get(`/integrations/${slug}`, (_req, res) => htmlCache(res, 300, 900).send(codingHarnessPage(BASE_URL, slug)));
}
// One page per published package (src/integration-pages.js); tool links resolve against CATALOG.
app.get("/integrations/:slug", (req, res) => {
  const html = integrationPage(BASE_URL, String(req.params.slug || ""), CATALOG, guideTitles());
  if (!html) return notFoundPage(res, { what: "Integration", href: "/integrations", label: "All integrations" });
  htmlCache(res, 300, 900).send(html);
});
// Explainers for the core terms (src/learn.js); /glossary links each term here.
app.get("/learn", (_req, res) => htmlCache(res, 300, 900).send(learnIndex(BASE_URL)));
app.get("/learn/:slug", (req, res) => {
  const html = learnPage(BASE_URL, String(req.params.slug || ""));
  if (!html) return notFoundPage(res, { what: "Explainer", href: "/learn", label: "All explainers" });
  htmlCache(res, 300, 900).send(html);
});
app.get("/pricing", (_req, res) => htmlCache(res, 300, 900).send(ledgerPricingPage(BASE_URL, CATALOG)));
// @inline-end
return { wantsJson };
}
