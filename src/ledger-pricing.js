// Machine Ledger — Pricing page
// Two-plan split (FREE / PAID), price-by-category receipt table, "beat the
// token math" comparison card, CTA, compact footer.

import { sellerAdMention } from "./seller-ads-copy.js";
import { maxOf, minOf } from "./spread-safe.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { ledgerShell, ledgerFooterCompact, esc, fmtNum } from "./ledger-chrome.js";
import { toolList } from "./pages.js";
import { cardReportsOnSale } from "./human-checkout.js";
import { isComputePayable, powCostPhrase } from "./pow.js";
import { isIdentityBoundRoute } from "./payments.js";
import { RAILS_OR, RAILS_SHORT, RAILS_COUNT } from "./rails.js";
import { tempoEnabled } from "./mpp-tempo.js";
import { mppMethodsSummary } from "./mpp-offers.js";
import { lightningListing } from "./lightning-pay-copy.js";
// Monitors cost what MONITOR_PRODUCTS says they cost. This page said "$3 a
// month" for three weeks after the 2026-08-23 repricing made it $5, while
// /monitors, the homepage FAQ and /company all said $5 - the guard written for
// exactly this class only inspected meta descriptions, not page bodies.
import { reportLadderProse } from "./report-tiers.js";
import { meteredTimeoutSentence } from "./metered-lead.js";
import { creditsKeyQualifier, creditsSalesEnabled, creditsPayShort, creditsCryptoOn } from "./credits-sales.js";
import { unspentRefundTrust } from "./credits-page.js";
import { sellablePacks } from "./credits.js";
import { OWN_SURFACE_SOURCES, creditsUrlFrom } from "./sale-source.js";
import { MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
import { leadForSurface, plainPayLine, FOLD_MARKER } from "./positioning.js";
import { awsPresence } from "./aws-presence.js";
import { manyCallsOptions, firstCallLine, returningWalletLine } from "./buyer-offers-copy.js";
const MONITOR_MONTHLY = reportLadderProse({ monitorProducts: MONITOR_PRODUCTS }).monthly || "see /monitors";

const priceNum = (t) => Number(String(t?.price ?? "").replace(/[^0-9.]/g, ""));
// Shortest exact form at the $0.001 grain: $0.01, $0.004, $0.033, $1.94.
const fmtUsd = (n) => { const s3 = n.toFixed(3); return `$${s3.endsWith("0") ? n.toFixed(2) : s3}`; };
// A row's figure, read from the catalog: the one price when every matching
// route charges it, else "from" the cheapest. Null when nothing matches, so a
// row the server cannot back is dropped rather than shown with a typed figure.
// These rows were typed and drifted (render quoted at $0.02 against $0.01,
// screenshot at $0.004 not mentioned, payments "from $0.002" against $0.001).
function priceLabel(tools, pred) {
  const v = tools.filter(pred).map(priceNum).filter((n) => Number.isFinite(n) && n > 0);
  if (!v.length) return null;
  const lo = minOf(v), hi = maxOf(v);
  return lo === hi ? fmtUsd(lo) : `from ${fmtUsd(lo)}`;
}

export function ledgerPricingPage(baseUrl, catalog, { credits = creditsSalesEnabled(), mpp = mppMethodsSummary().enabled } = {}) {
  const tools = toolList(catalog);
  // The paid plan's floor, read from the catalog like every row below.
  const floorPrices = tools.map(priceNum).filter((n) => Number.isFinite(n) && n > 0);
  const floor = floorPrices.length ? fmtUsd(minOf(floorPrices)) : "$0.001";
  const freeCount = tools.filter(isComputePayable).length;
  // Tools keyed on the signed payer are sold on the EVM rails alone (src/payments.js).
  const identityCount = tools.filter(isIdentityBoundRoute).length;
  // Tools sold from a credits key alone (`creditsOnly`): no wallet payment reaches them.
  const creditsOnlyCount = tools.filter((d) => d.creditsOnly === true).length;

  // Lightning (src/lightning-pay-copy.js) beside the chains while any of its
  // wires is on; null, and the page names no Lightning option, while all are off.
  const lightning = lightningListing();
  // Many calls on one payment, and the wallet's lower prices (src/buyer-offers-copy.js).
  const manyCalls = manyCallsOptions({ credits }).filter((r) => r.key !== "permit2");
  const walletPerks = [["first-call", firstCallLine(catalog)], ["returning-wallet", returningWalletLine()]].filter(([, line]) => line);

  // The lead's third sentence (src/positioning.js): card only while credits are
  // on sale, "by card" linked to /credits; MPP named only while this instance
  // sends MPP challenges (the home page reads the same switch).
  const wires = mpp ? "x402 or MPP" : "x402";
  const payHtml = esc(leadForSurface({ cards: credits, mpp }).pay).replace("by card", `<a id="pricing-card-path" href="${creditsUrlFrom("", OWN_SURFACE_SOURCES.pricing)}" style="color:var(--ink);">by card</a>`);

  // /reports and /monitors say "Not on sale by card on this server" on this same switch.
  const reports = cardReportsOnSale();
  const adMention = sellerAdMention({ style: "font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0;", linkStyle: "color:var(--ink);" });

  const canonical = baseUrl + "/pricing";
  // The card path is in the title only while credits are on sale (worded by
  // creditsPayShort: crypto only while CREDITS_CRYPTO is on).
  const title = credits
    ? `Pricing - pay per call by ${creditsPayShort()} or x402, 500+ tools | Agent402`
    : `Pricing - x402 pay-per-call, 500+ tools | Agent402`;
  // Every way to pay this page lists, in its first sentence (a search result
  // shows little more): credits only while they are on sale, worded by
  // creditsPayShort like the title.
  // While credits are on sale it leads with three prices a search result can
  // quote, each read from the catalog, then the card and the wallet (the
  // second sentence is worded to fit the 155 characters in either checkout state).
  const listPrice = (slug) => tools.find((t) => t.slug === slug)?.price || null;
  const quoted = { search: listPrice("search"), answer: listPrice("answer"), extract: listPrice("extract"), render: listPrice("render"), screenshot: listPrice("screenshot"), ttsLite: listPrice("tts-lite") };
  const description = credits && quoted.search && quoted.extract && quoted.render
    ? `Agent402 pricing: web search ${quoted.search} a call, page read ${quoted.extract}, browser render ${quoted.render}. ${creditsCryptoOn() ? "Prepaid credits by card or crypto, or a wallet over x402." : "Pay by card with prepaid credits, or from a wallet over x402."}`
    : `Pay per call ${credits ? `with prepaid credits (bought by ${creditsPayShort()}), ` : ""}from a wallet in ${RAILS_SHORT}, or free with proof-of-work. From ${floor}/call over ${wires}. No signup${credits ? " to pay from a wallet" : ""}, no minimum${reports ? "; card welcome for reports; monitors are the one subscription" : ""}. ${fmtNum(freeCount)} tools free, the rest of the 500+ from ${floor}.`;

  // -- feature-list helpers --------------------------------------------------
  // On the dark paid card the tick is --accent-lit: panels never take the page accent.
  const check = (text, onPanel = false) =>
    `<div style="display:flex;gap:var(--sp-2);"><span style="color:var(${onPanel ? "--accent-lit" : "--accent"});font-family:var(--font-mono);font-weight:700;">\u2713</span> ${esc(text)}</div>`;
  const dim = (text) =>
    `<div style="display:flex;gap:var(--sp-2);"><span style="color:var(--faint);font-family:var(--font-mono);font-weight:700;">\u00b7</span> <span style="color:var(--faint);">${esc(text)}</span></div>`;

  // -- price-by-category receipt rows ----------------------------------------
  // "Name: what it covers": the name, then the note; on a phone the note takes
  // a muted line of its own under the name instead of wrapping into it. A
  // name that is a route reads as code.
  // A row with a page of its own links its name to it (`href`).
  const rowLabel = (label, href = null) => {
    const at = label.indexOf(": ");
    const text = (n) => (n.startsWith("/") ? `<code>${esc(n)}</code>` : esc(n));
    const name = (n) => (href ? `<a class="pr-name" href="${esc(href)}">${text(n)}</a>` : text(n));
    return at < 0 ? name(label) : `${name(label.slice(0, at))}<span class="pr-note"><span class="pr-sep">: </span>${esc(label.slice(at + 2))}</span>`;
  };
  const receiptRow = (label, price, isLast, href = null) =>
    `<div class="pr-row" style="display:flex;align-items:baseline;gap:var(--sp-2);padding:var(--sp-3) var(--sp-4h);${isLast ? "" : "border-bottom:1px solid var(--hairline);"}"><span>${rowLabel(label, href)}</span><span style="flex:1;border-bottom:1.5px dotted var(--dash);transform:translateY(-4px);"></span><span style="font-weight:700;color:var(--accent);white-space:nowrap;">${esc(price)}</span></div>`;

  const CHEAP_CATEGORIES = new Set(["text", "math", "encoding", "time", "validation", "conversion"]);
  // A tool's own page, only for a tool this catalog serves. The market data
  // row stays unlinked: /markets is the blockchain data page.
  const toolHref = (slug) => (tools.some((t) => t.slug === slug) ? `/tools/${slug}` : null);
  const receiptRows = [
    ["Most tools: text, math, encoding, time, validation, convert", priceLabel(tools, (t) => CHEAP_CATEGORIES.has(t.category))],
    ["Agent memory: write, recall, grant, audit", priceLabel(tools, (t) => t.category === "memory")],
    ["Payments and x402: decode, verify, quote, audit", priceLabel(tools, (t) => t.category === "payments" || t.category === "x402")],
    ["Article extract: clean markdown out", priceLabel(tools, (t) => t.slug === "extract"), toolHref("extract")],
    ["Headless browser: render and screenshot (real Chromium)", priceLabel(tools, (t) => t.slug === "render" || t.slug === "screenshot"), toolHref("render")],
    ["Web search: results, news, cited answers", priceLabel(tools, (t) => ["search", "search-news", "answer"].includes(t.slug)), toolHref("search")],
    [`Market data: ${tools.some((t) => t.slug === "stock-quote") ? "stock and " : ""}crypto quotes, perp funding`, priceLabel(tools, (t) => ["stock-quote", "crypto-price", "perp-funding", "perp-basis"].includes(t.slug))],
    ["Text to speech: three voice tiers", priceLabel(tools, (t) => ["tts-lite", "tts", "tts-hd"].includes(t.slug)), "/speech"],
    ["Transcription: audio to text", priceLabel(tools, (t) => ["transcribe", "transcribe-pro"].includes(t.slug)), "/speech"],
  ].filter((r) => r[1]);

  // Prices read from the route itself; the metered route's catalog price is
  // its floor (the real price is quoted per request), hence "from".
  const gatewayPrice = (path, prefix = "") => { const p = priceLabel(tools, (t) => t.path === path); return p ? `${prefix}${p}` : null; };
  const gatewayRows = [
    ["/v1/metered/chat/completions: quoted per request; paid with the x402 upto scheme (you sign a maximum), you pay for actual usage plus the quote's fixed part", gatewayPrice("/v1/metered/chat/completions", "from ")],
    ["/v1/metered/messages: Anthropic Messages wire, quoted per request", gatewayPrice("/v1/metered/messages", "from ")],
    ["/v1/embeddings: default-on cache, same payer's repeat free", gatewayPrice("/v1/embeddings")],
    ["/v1/nano/chat/completions: high-frequency agent loops", gatewayPrice("/v1/nano/chat/completions")],
    ["/v1/auto/chat/completions: model optional, eval-ranked routing", gatewayPrice("/v1/auto/chat/completions")],
    ["/v1/chat/completions: budget/mid models", gatewayPrice("/v1/chat/completions")],
    ["/v1/images/generations: one image per call", gatewayPrice("/v1/images/generations")],
    ["/v1/audio/speech: OpenAI TTS wire, mp3/pcm bytes out", gatewayPrice("/v1/audio/speech")],
    ["/v1/pro/chat/completions: frontier models", gatewayPrice("/v1/pro/chat/completions")],
    ["/v1/premium/chat/completions: the largest models", gatewayPrice("/v1/premium/chat/completions")],
  ].filter((r) => r[1]);

  const extraCss = `
/* A name that links: one line, and a target of at least 24px. */
.pr-name{display:inline-flex;align-items:center;min-height:24px;white-space:nowrap;color:var(--ink)}
/* Under 360px a row puts its price under its label, with no leader between. */
@media (max-width:359px){.pr-row{flex-wrap:wrap}.pr-row > span:nth-child(2){display:none}}
@media (max-width:600px){.pr-note{display:block;color:var(--muted);font-family:var(--font-body);font-size:var(--fs-sm);line-height:1.45}.pr-sep{display:none}}
@media (max-width: 900px) {
  .ml-pricing-plans { grid-template-columns: minmax(0,1fr) !important; }
  .ml-pricing-plans > div:not(:last-child) { border-right: none !important; border-bottom: 1px solid var(--hairline) !important; }
}
`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: "Agent402 Pricing",
    url: canonical,
    description,
    isPartOf: { "@id": `${baseUrl}/#website` },
  };

  // The card plan: what a person with no wallet pays with, before the puzzle and the coins.
  const smallest = credits ? minOf(Object.values(sellablePacks()).map((p) => p.cents / 100)) : 0;
  const cardPlan = credits && smallest > 0 ? `      <!-- CARD -->
      <div id="pricing-card" style="padding:var(--sp-6);border-right:1px solid var(--hairline);background:var(--card);">
        <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);letter-spacing:.08em;margin-bottom:var(--sp-3);">CARD \u00b7 PREPAID CREDITS</div>
        <div style="display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--sp-2);margin-bottom:var(--sp-1);">
          <span style="font-family:var(--font-body);font-weight:900;font-size:var(--fs-5xl);letter-spacing:-.03em;">$${esc(String(smallest))}</span>
          <span style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);">to start</span>
        </div>
        <p style="font-size:var(--fs-base);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-4h);">Buy credits by card and sign in with your email. Run tools on this site or from your AI app. No crypto and no code.</p>
        <p style="margin:0 0 var(--sp-4h);"><a class="btn btn-primary" id="pricing-buy" href="${creditsUrlFrom("", OWN_SURFACE_SOURCES.pricing)}">Buy credits</a></p>
        <div style="display:flex;flex-direction:column;gap:var(--sp-2);font-size:var(--fs-md);border-top:1px solid var(--hairline);padding-top:var(--sp-4h);">
          ${check(`Each call at its list price, from ${floor}`)}
          ${check("Only a successful call comes off your balance")}
          ${check("No fees and no expiry date")}
          ${check(unspentRefundTrust())}
        </div>
        <p style="font-size:var(--fs-md);margin:var(--sp-4h) 0 0;"><a id="pricing-pay-per-call" href="/pay-per-call-api" style="color:var(--ink);">How an agent pays per call by card</a></p>
      </div>
` : "";

  // The answer under "What each call costs.": the prices people ask for, in
  // sentences, each figure read from the catalog and each tool linked to its
  // page. A sentence prints only when every tool it prices is served.
  const A = (href, text) => `<a href="${esc(href)}" style="color:var(--ink);">${esc(text)}</a>`;
  const hasSlug = (slug) => tools.some((t) => t.slug === slug);
  const costsSentences = [
    quoted.search && quoted.answer ? `A ${A("/tools/search", "web search")} costs ${esc(quoted.search)} per call, and a ${A("/tools/answer", "cited answer")} written from live search results costs ${esc(quoted.answer)} (model-backed).` : "",
    quoted.extract && quoted.render && quoted.screenshot ? `Reading a ${A("/tools/extract", "web page as markdown")} costs ${esc(quoted.extract)}, a page opened in a ${A("/tools/render", "real browser")} ${esc(quoted.render)}, and a ${A("/tools/screenshot", "screenshot")} ${esc(quoted.screenshot)}.` : "",
    quoted.ttsLite && hasSlug("tts") && hasSlug("tts-hd") ? `${A("/speech", "Text to speech")} costs ${esc(quoted.ttsLite)} a call on the lite tier, and the two higher tiers are quoted per request from the length of the text (model-backed).` : "",
  ].filter(Boolean);
  const costsAnswer = costsSentences.length ? [...costsSentences, credits
    ? `${A(creditsUrlFrom("", OWN_SURFACE_SOURCES.pricing), "Buy credits")} by ${esc(creditsPayShort())} and each successful call comes off the balance at its list price, or pay each call from a wallet over x402.`
    : "Each call is paid from a wallet over x402."].join(" ") : "";

  const body = `
  <!-- HEAD -->
  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-6);">
    <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3h);">$ <code>GET /pricing</code></div>
    <h1 class="ml-h1-display">Pricing</h1>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0;">${esc(plainPayLine({ cards: credits }))}</p>
    <p style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:var(--sp-3h) 0 0;">${payHtml} A wallet pays small amounts per call in <a href="#chains" style="color:var(--ink);">${esc(RAILS_COUNT)}</a>, and for a free tool the caller's computer solves a small puzzle (proof-of-work) instead. No minimum${reports ? `; ${credits ? "" : "card welcome at "}<a href="/reports" style="color:var(--ink);">${credits ? "finished reports by card" : "/reports"}</a>${monitorSalesEnabled() ? `, and monitors are the one subscription (${MONITOR_MONTHLY}, cancel anytime)` : ""}` : ""}.</p>${awsPresence() ? `
    <p id="pricing-aws" style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:var(--sp-3h) 0 0;">Agent402 tools are also sold in AWS Marketplace at the same per-call prices, paid on your AWS bill through Amazon Bedrock AgentCore Payments: <a href="${esc(awsPresence().guidePath)}" style="color:var(--ink);">setup guide</a>.</p>` : ""}
  </section>
  ${FOLD_MARKER}

  <!-- PLANS: card first while credits are on sale -->
  <section data-reveal-eager style="max-width:1180px;margin:0 auto;padding:0 var(--sp-6);">
    <div class="ml-pricing-plans receipt" style="display:grid;grid-template-columns:repeat(${credits ? 3 : 2},minmax(0,1fr));gap:0;border:1px solid var(--hairline);">
${cardPlan}      <!-- FREE -->
      <div style="padding:var(--sp-6);border-right:1px solid var(--hairline);background:var(--card);">
        <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);letter-spacing:.08em;margin-bottom:var(--sp-3);">FREE \u00b7 PROOF-OF-WORK</div>
        <div style="display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--sp-2);margin-bottom:var(--sp-1);">
          <span style="font-family:var(--font-body);font-weight:900;font-size:var(--fs-5xl);letter-spacing:-.03em;">$0.00</span>
          <span style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);">/ call</span>
        </div>
        <p style="font-size:var(--fs-base);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-4h);">Solve a short sha256 puzzle (${esc(powCostPhrase())}) instead of paying. No wallet at all.</p>
        <div style="display:flex;flex-direction:column;gap:var(--sp-2);font-size:var(--fs-md);border-top:1px solid var(--hairline);padding-top:var(--sp-4h);">
          ${check(`${fmtNum(freeCount)} pure-CPU tools`)}
          ${check("Nothing to fund")}
          ${check("Hosted MCP connector runs these free")}
          ${dim("Rate-limited; browser/GPU tools excluded")}
        </div>
      </div>
      <!-- USDC -->
      <div style="padding:var(--sp-6);background:var(--panel);position:relative;">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--sp-2) var(--sp-3);margin-bottom:var(--sp-3);">
          <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--on-panel-dim);letter-spacing:.08em;white-space:nowrap;">PAID \u00b7 STABLECOIN OVER ${mpp ? "x402 OR MPP" : "x402"}</div>
          <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;color:var(--accent-lit);border:1.5px solid var(--accent-lit);padding:var(--sp-0h) var(--sp-2);">x402</div>
        </div>
        <div style="display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--sp-2);margin-bottom:var(--sp-1);">
          <span style="font-family:var(--font-body);font-weight:900;font-size:var(--fs-5xl);letter-spacing:-.03em;color:var(--on-panel);">${esc(floor)}</span>
          <span style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--on-panel-dim);white-space:nowrap;">/ call and up</span>
        </div>
        <p style="font-size:var(--fs-base);line-height:1.5;color:var(--on-panel-muted);margin:0 0 var(--sp-3);">An ${esc(wires)} client signs the stablecoin payment from the agent's own wallet and retries, settling in seconds.</p>
        <p id="chains" style="font-size:var(--fs-sm);line-height:1.5;color:var(--on-panel-muted);margin:0 0 var(--sp-4h);">x402 takes ${esc(RAILS_OR)}${tempoEnabled() ? "; MPP also settles natively on Tempo" : ""}.</p>${lightning ? `
        <p id="lightning" style="font-size:var(--fs-sm);line-height:1.5;color:var(--on-panel-muted);margin:0 0 var(--sp-4h);">${lightning.pricing('style="color:var(--on-panel);"')}</p>` : ""}
        <div style="display:flex;flex-direction:column;gap:var(--sp-2);font-size:var(--fs-md);color:var(--on-panel);border-top:1px solid var(--panel-rule-2);padding-top:var(--sp-4h);">
          ${check(`Every ${creditsOnlyCount ? "wallet-paid tool" : "tool"} on an EVM chain, including browser and memory`, true)}
          ${creditsOnlyCount ? check(`${fmtNum(creditsOnlyCount)} ${creditsOnlyCount === 1 ? "tool is" : "tools are"} paid from a prepaid credits key only`, true) : ""}
          ${identityCount ? check(`${fmtNum(identityCount)} ${identityCount === 1 ? "tool that knows you by the wallet that pays takes" : "tools that know you by the wallet that pays (memory among them) take"} an EVM payment only`, true) : ""}
          ${check("A fixed price per tool call; for a metered model call you can sign a maximum and pay for actual usage plus the fixed part the quote names (the x402 upto scheme)", true)}
          ${check("Non-custodial: you sign each payment, we hold no balance", true)}
          ${check("Spend caps refuse a runaway model before paying", true)}
        </div>
      </div>
    </div>
  </section>

  <!-- PRICE BY CATEGORY -->
  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-${costsAnswer ? "3" : "5"});">What each call costs.</h2>${costsAnswer ? `
    <p id="pricing-answer" style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);">${costsAnswer}</p>` : ""}
    <div style="border:1px solid var(--hairline);background:var(--card);font-family:var(--font-mono);font-size:var(--fs-md);border-radius:var(--radius);">
      ${receiptRows.map((r, i) => receiptRow(r[0], r[1], i === receiptRows.length - 1, r[2] || null)).join("\n      ")}
    </div>
    <div class="ml-meta" style="font-size:var(--fs-xs);margin-top:var(--sp-3);"><span>live machine-readable prices</span><span>GET /api/pricing</span><span>GET /openapi.json</span></div>
  </section>

  <!-- LLM GATEWAY -->
  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-3);">The <code>/v1</code> LLM gateway.</h2>
    <p style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);">Point any OpenAI SDK at <code>base_url https://agent402.tools/v1/metered</code> and every request is quoted from its own body before payment, then settled at what the call actually used, under that quote. ${esc(meteredTimeoutSentence())} The flat tiers below stay for callers that want one fixed price; omit the model on the auto tier and the gateway picks one for the prompt.</p>
    <div style="border:1px solid var(--hairline);background:var(--card);font-family:var(--font-mono);font-size:var(--fs-md);border-radius:var(--radius);">
      ${gatewayRows.map((r, i) => receiptRow(r[0], r[1], i === gatewayRows.length - 1)).join("\n      ")}
    </div>
    <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin-top:var(--sp-3);">full wire format: <a href="/docs#gateway" class="ml-tap" style="color:var(--faint);">/docs</a></div>
    <p style="font-size:var(--fs-sm);line-height:1.5;color:var(--faint);margin:var(--sp-2) 0 0;">A credits key${creditsKeyQualifier()} also works as the API key.${credits ? ` <a id="pricing-credits" href="/credits" style="color:var(--ink);">Prepaid credits</a>, bought by ${creditsPayShort()}, pay for this gateway and most paid tools with no wallet.` : ""}</p>
  </section>

  <!-- The volume path: an x402 exact payment is one authorization signed and
       one settlement waited on per call. Every way one payment covers many
       calls is listed, each row only while its offer is on
       (src/buyer-offers-copy.js); the free first call and the returning-wallet
       price follow, each only while its switch is on. -->
  <section id="many-calls" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-6) var(--sp-6);border-radius:var(--radius);">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-2);">Paying for many calls</h2>
      <p style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);">Paying exact over x402 signs one authorization and waits on one settlement per request: fine for ten calls, the wrong shape for ten thousand. Each way below covers many calls with one deposit, key or approval, and charges only the answers that succeed.</p>
      ${manyCalls.length ? `<ul style="list-style:none;padding:0;margin:0 0 var(--sp-5);max-width:var(--measure);">
        ${manyCalls.map((r) => `<li data-many-calls="${esc(r.key)}" style="margin:0 0 var(--sp-3h);font-size:var(--fs-base);line-height:1.55;color:var(--muted);"><strong style="color:var(--ink);font-weight:600;">${esc(r.title)}.</strong> ${esc(r.text)} <a href="${esc(r.href)}" class="ml-tap" style="color:var(--ink);">${esc(r.label)}</a></li>`).join("\n        ")}
      </ul>` : ""}
      <div>
          <div style="font-family:var(--font-mono);font-size:var(--fs-xs);font-weight:700;margin-bottom:var(--sp-1);">Keep the wallet &middot; approve once</div>
          <p style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-2);">A one-time Permit2 approval for USDC on Base (one on-chain transaction, which needs a little ETH on Base for gas) lets the gateway settle actual usage plus the per-request fixed part the quote carries, under each quote, with no fixed tier to overpay into. This way of paying is non-custodial, and the approval is yours to revoke.</p>
          <div style="overflow-x:auto;"><code style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);white-space:nowrap;background:transparent;">npx agent402-model-provider permit2-approve</code></div>
          <p style="font-size:var(--fs-sm);line-height:1.5;color:var(--faint);margin:var(--sp-2) 0 0;">The approval belongs to the wallet, so it applies to any client that pays from it, not only OpenClaw.</p>
        </div>
    </div>
  </section>
${walletPerks.length ? `
  <!-- What a wallet pays less for, each line only while its switch is on. -->
  <section id="wallet-prices" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-3);">Lower prices for a wallet</h2>
    ${walletPerks.map(([key, line]) => `<p data-wallet-price="${key}" style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-2);">${esc(line)}</p>`).join("\n    ")}
  </section>
` : ""}
${adMention ? `
  <!-- For a seller: the optional ad, only while a place for one is sold. -->
  <section id="seller-ad" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-3);">If you sell an API</h2>
    <p style="font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-2);">Listing it is free: <a href="/sell" style="color:var(--ink);">/sell</a>.</p>
    ${adMention}
  </section>
` : ""}  <!-- CTA -->
  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
    <div style="border:1px solid var(--hairline);background:var(--panel);padding:var(--sp-6) var(--sp-6);display:flex;align-items:center;justify-content:space-between;gap:var(--sp-5);flex-wrap:wrap;border-radius:var(--radius);">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);line-height:1;letter-spacing:-.02em;margin:0;color:var(--on-panel);">Start on the free tier</h2>
      <div style="display:flex;flex-wrap:wrap;gap:var(--sp-3);">
        <a class="btn btn-secondary on-panel" href="/docs">Quickstart \u2192</a>
        <a href="/tools" style="white-space:nowrap;background:transparent;border:1.5px solid var(--panel-rule-2);color:var(--on-panel);font-family:var(--font-mono);font-weight:700;font-size:var(--fs-md);text-decoration:none;padding:var(--sp-3) var(--sp-4h);">Browse tools</a>
      </div>
    </div>
  </section>

${ledgerFooterCompact()}`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    activePath: "/pricing",
    jsonLd,
    extraCss,
    body,
  });
}
