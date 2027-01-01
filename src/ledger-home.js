// Machine Ledger: the home page ("Agent402 Ledger"), Aug 2026 revamp, trimmed
// 2026-11 to five blocks: hero (what it is, three proof points, one action,
// the live payments panel), the two doors (agents: a first call, endpoints,
// prices and the free tier; people:
// reports and monitors), three short claims with the chain marks, a two-line
// sell block, and a short FAQ. The full "Why pay here" rows and the comparison
// table live on /docs#why; the seller board on /leaderboard; the demand lanes
// on /tools/bestsellers; the proof-of-work demo on /playground.

import { brandName } from "./own-copy.js";
import { maxOf, minOf } from "./spread-safe.js";
import { LOCAL_WALLET_ID } from "./default-payer.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { siteOrgLd } from "./site-org.js";
import { isHostedService } from "./operator-identity.js";
import { ledgerShell, ledgerFooterCompact, esc, decideLive, sectionMeta, fmtNum, codeBlock } from "./ledger-chrome.js";
import { whyHomeClaims, WHY_POINTS } from "./why.js";
import { decideConfig } from "./decide/config.js";
import { toolList } from "./pages.js";
import { weatherJobs, weatherLead, WEATHER_LEAD_HEADING, WEATHER_PATH } from "./weather-page.js";
import { paidAssemblySection, paidAssemblyScript, PAID_ASSEMBLY_CSS } from "./paid-call-assembly.js";
import { RAILS_SHORT, liveRails } from "./rails.js";
import { CAIP2_NAMES } from "./stats.js";
import { CHAIN_ORDER, chainChipTitle } from "./chain-logos.js";
import { routerPayChains } from "./tools/route-execute.js";
import { railKey, chainDisplayName, countWord } from "./rails.js";
import { tempoEnabled } from "./mpp-tempo.js";
import { lightningListing, LIGHTNING_DOCS_PATH } from "./lightning-pay-copy.js";
import { HUMAN_PRODUCTS, cardReportsOnSale, cardCheckoutOffered } from "./human-checkout.js";
import { creditsSalesEnabled, creditsConnectorOn } from "./credits-sales.js";
import { MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
import { MAX_FULL_PER_SUB_30D } from "./monitor-scheduler.js";

import { REPO_URL } from "./repo-link.js";
import { powCostPhrase } from "./pow.js";
import { METERED_WIRES, meteredQuoteSentence, flatTiersLine } from "./metered-lead.js";
import { awsPresence } from "./aws-presence.js";
import { NEW_HERE_HREF, NEW_HERE_LABEL, LEAD_H1, LEAD_TITLE, LEAD_ACTIONS_LINE, LEAD_ACTION_LINKS, LEAD_FRESH, leadForSurface, payLine, plainLine, plainPayLine, PAY_BY_CARD_DOOR, PAY_FROM_WALLET_DOOR, FOLD_MARKER } from "./positioning.js";
import { receiptsServed } from "./receipt-signing.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { STYLE_OPEN } from "./style-hash.js";
// PRICES IN COPY ARE DERIVED, NEVER TYPED.
//
// These chips were hardcoded and went stale at the 2026-08-23 repricing: the
// homepage advertised "Dossier $1" against a $3 product, and "Monitor $3/mo"
// against $5. A visitor clicked a price we do not charge. The same class was
// caught in page meta descriptions the same week and fixed by deriving them;
// this is the instance that fix did not reach, because test-price-prose only
// reads a page's description, never its body.
const usd = (cents) => `$${Number(cents) % 100 === 0 ? Number(cents) / 100 : (Number(cents) / 100).toFixed(2)}`;
const cardCents = Object.values(HUMAN_PRODUCTS || {}).map((p) => Number(p?.price)).filter((n) => Number.isFinite(n) && n > 0);
const CARD_LO = cardCents.length ? minOf(cardCents) / 100 : 2;
const CARD_HI = cardCents.length ? maxOf(cardCents) / 100 : 5;
const monCents = Object.values(MONITOR_PRODUCTS || {}).map((p) => Number(p?.price)).filter((n) => Number.isFinite(n) && n > 0);
const MON_USD = monCents.length ? minOf(monCents) / 100 : 5;
const usd0 = (n) => `$${Number(n).toFixed(0)}`;
// The AggregateOffer ceiling, read from the catalog rather than typed. It sat
// at a literal "1.50" while the real top price was $3.30 (route-execute-pro),
// so our structured data understated the range by more than half.
const maxPriceUsd = (catalog) => {
  const nums = Object.values(catalog || {}).map((t) => Number(String(t?.price ?? "").replace(/[^0-9.]/g, ""))).filter((n) => Number.isFinite(n) && n > 0);
  return nums.length ? maxOf(nums) : 1.5;
};
// The catalog's cheapest price, read the same way.
const minPriceUsd = (catalog) => {
  const nums = Object.values(catalog || {}).map((t) => Number(String(t?.price ?? "").replace(/[^0-9.]/g, ""))).filter((n) => Number.isFinite(n) && n > 0);
  return nums.length ? minOf(nums) : 0.001;
};
function cardPrice(product) {
  const p = HUMAN_PRODUCTS?.[product]?.price;
  return Number.isFinite(p) ? usd(p) : "";
}
function monitorPrice() {
  // Every monitor is the same price today; if that stops being true this reads
  // the cheapest, so the chip can never advertise less than we charge.
  const prices = Object.values(MONITOR_PRODUCTS || {}).map((m) => m?.price).filter(Number.isFinite);
  return prices.length ? usd(minOf(prices)) : "";
}

// A route's price as the catalog states it, or "" when the server does not
// serve that slug (the row then shows no figure rather than a typed one).
const slugPrice = (tools, slug) => String(tools.find((t) => t.slug === slug)?.price || "");

/** Real per-rail settlement counts, sorted by volume. Same CAIP2_NAMES join
 * as /what-is-x402's rails table - single source of truth, can't drift. */
export function railsByVolume(stats, { tempo = tempoEnabled() } = {}) {
  const byNet = stats?.toolCallsServed?.viaUSDCByNetwork || {};
  const rows = liveRails().map((r) => {
    const key = CAIP2_NAMES[r.caip2] || r.name.toLowerCase();
    const n = Number(byNet[key]) || 0;
    return { name: r.name, asset: r.asset, slug: railKey(r), href: `/${railKey(r)}`, title: chainChipTitle(r.name), n, calls: n ? fmtNum(n) : "·" };
  });
  // Tempo settles over its own MPP relay, not an x402 facilitator, so it is
  // not in RAILS (which drives accepts and the on-chain scan). Its per-call
  // settlements are still tallied under the "tempo" key of the same counter,
  // so it gets a row here whenever it is enabled or has settled traffic.
  const tempoN = Number(byNet.tempo) || 0;
  if (tempo || tempoN) rows.push({ name: "Tempo", asset: "USDC.e", slug: "tempo", href: "/what-is-mpp", title: "Tempo native MPP settlement", n: tempoN, calls: tempoN ? fmtNum(tempoN) : "·" });
  return rows.sort((a, b) => b.n - a.n);
}

// The Decide planner, as a row of the agents table: rendered only when the
// decide tools are live (the chrome flag the server sets at boot); the price
// is read from the decide config.
function decideRowHtml() {
  const c = decideConfig();
  const usd = (n) => `$${Number(n).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
  return `<a class="hm-decide" href="/decide" style="display:flex;justify-content:space-between;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4);border-top:1px solid rgba(255,255,255,.07);text-decoration:none;color:var(--on-panel-soft);"><span>POST /api/decide</span><span style="color:var(--accent-lit);white-space:nowrap;">from ${esc(usd(c.prices.quick))}</span></a>`;
}

// leaderboardSnapshot is still passed by the server; the seller board itself
// lives on /leaderboard since the 2026-11 trim, so the home page reads nothing from it.
// `proof` is the hero's first-party figures (src/home-proof.js
// homeProofFigures), read from caches by the server so the page never waits on
// a source; a figure the server has no value for is simply absent.
/** What a card pays for, read from the switches that sell it: any paid tool
 *  while prepaid credits are on sale, otherwise the report and monitor
 *  storefront, otherwise nothing ("" leaves card out of the copy). */
export function cardPayClause({ credits = creditsSalesEnabled(), storefront = cardCheckoutOffered() } = {}) {
  if (credits) return "or by card";
  if (storefront) return "reports and monitors also by card";
  return "";
}

/** The social card's subtitle and rail tag (/card.png, /card.svg): the card
 *  clause is scoped by cardPayClause. */
export function socialCardText(_toolCount, opts) {
  const card = cardPayClause(opts);
  return {
    subtitle: "Agents find, pay for and verify paid calls over x402 and MPP.",
    railsTag: card === "or by card" ? "x402 · MPP · card" : card ? "x402 · MPP · reports by card" : "x402 · MPP",
    toolsTag: "500+ tools on the same rails",
  };
}

/** The home meta description: the snippet a search result shows. It says
 *  what buyers pay for (each has a page: /ai-chat, /images-and-video,
 *  /markets), then how a call is paid in the shared sentence
 *  (src/positioning.js payLine): card first while credits are on sale, MPP
 *  only when `mpp` is on (the page's own switches). `receipts` is accepted
 *  for callers that pass it and changes nothing. */
export function homeDescription(opts) {
  const mpp = opts && "mpp" in opts ? Boolean(opts.mpp) : true;
  const cards = opts && "credits" in opts ? Boolean(opts.credits) : creditsSalesEnabled();
  return `AI chat, images, video and blockchain data for AI agents, plus 500+ more tools. ${payLine({ cards, mpp })}`;
}

/** The lead's actions, each phrase linked to its tool page when this catalog
 *  lists the tool (src/positioning.js LEAD_ACTION_LINKS). */
export function leadActionsHtml(tools) {
  const listed = new Set((tools || []).map((t) => t.slug));
  return LEAD_ACTION_LINKS.reduce((html, { phrase, slug }) => (listed.has(slug)
    ? html.replace(esc(phrase), `<a class="hm-act" data-slug="${esc(slug)}" href="/tools/${esc(slug)}">${esc(phrase)}</a>`)
    : html), esc(LEAD_ACTIONS_LINE));
}

export function ledgerHomePage(baseUrl, catalog, stats, _leaderboardSnapshot, _skillPacks, { settledOnChain = 0, external = null, proof = [], chainsOffered, mpp = true, receipts = receiptsServed(), credits = creditsSalesEnabled(), connector = creditsConnectorOn(), aws = awsPresence() } = {}) {
  const tools = toolList(catalog);
  const count = tools.length;
  const served = stats?.toolCallsServed || {};
  // The hero's paid figure is EXTERNAL payments only (buyers outside our
  // wallets, the /revenue headline); our own test purchases are footnoted
  // under it, and with no external reading the figure is left out rather than
  // replaced by a total that includes our own traffic.
  const hasExternal = external && Number.isFinite(Number(external.count)) && Number(settledOnChain) > 0;
  const ownTestPurchases = hasExternal ? Math.max(0, Number(settledOnChain) - Number(external.settled ?? external.count)) : 0;
  // The live view's /embed may be framed only by agent402.tools, so a server
  // on any other origin (a self-hosted copy, CI on 127.0.0.1) links to it
  // instead of rendering a frame the browser would refuse.
  const liveEmbed = /^https:\/\/(www\.)?agent402\.tools\/?$/i.test(String(baseUrl || ""));
  // The receiving wallet's public record. The hosted service links its own
  // published address; a server run by someone else links the wallet IT is
  // configured with, on that network's explorer, and links nothing when it
  // has no wallet (free mode) or its network has no explorer listed here.
  const verifyLink = isHostedService(baseUrl)
    ? `<a href="https://basescan.org/address/0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0#tokentxns" class="ml-tap" style="color:var(--accent-lit);text-decoration:none;">verify on Basescan ↗</a>`
    : walletRecordLink(stats);
  const figures = (Array.isArray(proof) ? proof : []).filter((f) => f && f.value);
  // Three proof points at most in the hero, in the order the server gives
  // them: the median latency is drawn when one of the first three is missing.
  const heroFigures = figures.slice(0, 3);
  // The revenue tag and the footnote speak to the paid figure, so they show only beside it.
  const paidShown = hasExternal && heroFigures.some((f) => f.key === "paid");
  const heroFootnote = paidShown && ownTestPurchases > 0 ? `<div class="ml-meta" style="font-size:var(--fs-2xs);color:var(--faint);margin:0;">${fmtNum(ownTestPurchases)} of our own test purchases are not counted above.</div>` : "";
  // While a payment may still be missing from it, the figure says so.
  const heroSyncing = paidShown && external.syncing ? `<div class="ml-meta" style="font-size:var(--fs-2xs);color:var(--faint);margin:0;">Some payments are still being added.</div>` : "";
  const proofMeta = ["Agent402", ...(paidShown ? [`$${Number(external.usd || 0).toFixed(2)} external revenue`] : [])];
  const proofHtml = heroFigures.length
    ? `<div class="hm-own-wrap" style="display:flex;flex-direction:column;gap:var(--sp-3);padding-top:var(--sp-5);border-top:1px solid var(--hairline);"><div class="ml-meta" style="font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin:0;">${proofMeta.map((t) => `<span>${esc(t)}</span>`).join("")}</div>
          <div class="hm-own" style="--hm-own-n:${heroFigures.length};">${heroFigures.map((f) => `<a class="hm-own-fig" id="hm-own-${esc(f.key)}" href="${esc(f.href)}" data-as-of="${esc(f.asOf)}" title="as of ${esc(f.asOf)}"><span class="hm-own-v">${esc(f.value)}</span><span class="hm-own-l">${esc(f.label)}</span></a>`).join("")}</div>
          ${heroFootnote}${heroSyncing}</div>`
    : "";
  // The lead (src/positioning.js): the h1, the actions it names (each linked to
  // its tool page), the fresh-read sentence, then how a call is paid, read from
  // the switches that sell card and the connector sign-in, with each wire name
  // linked. The two doors under it are the card path (only while credits are
  // on sale) and the wallet path.
  const lead = leadForSurface({ cards: credits, connector: credits && connector, mpp });
  // The hero's links are the lead's three examples, the pay doors' actions
  // (two per door; the card door only while credits are on sale) and "New
  // here?": the pay line's words stay, unlinked; the doors, the nav and the
  // footer reach /credits and /101.
  const payHtml = esc(lead.pay);
  const leadHtml = `${leadActionsHtml(tools)} ${esc(LEAD_FRESH)}`;
  const doorLink = 'class="hm-paydoor-link ml-tap" style="font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--dash);white-space:nowrap;"';
  const cardDoorHtml = lead.card ? `<div class="hm-card hm-paydoor" id="hm-pay-card">
            <h2 class="hm-paydoor-h">${esc(PAY_BY_CARD_DOOR)}</h2>
            <p>${esc(lead.connector ? lead.connectorLine : "No wallet needed.")}</p>
            <div class="hm-paydoor-act"><a data-a402-door="card" class="btn btn-primary" id="hm-card-path" href="/credits">Buy credits</a><a ${doorLink} href="/start${lead.connector ? "#apps" : ""}">Add to your agent</a></div>
          </div>` : "";
  const walletDoorHtml = `<div class="hm-card hm-paydoor" id="hm-pay-wallet">
            <h2 class="hm-paydoor-h">${esc(PAY_FROM_WALLET_DOOR)}</h2>
            <p>Your agent pays each call from its own wallet over ${mpp ? "x402 or MPP" : "x402"}, with no API key. An x402 payment settles after a successful answer.</p>
            <div class="hm-paydoor-act"><a data-a402-door="wallet" class="btn btn-primary" href="/start">Add to your agent</a><a ${doorLink} data-a402-door="local" href="/start#${LOCAL_WALLET_ID}">Install a local wallet</a></div>
          </div>`;
  // The exception to the wallet door's settle line, as one note under both
  // doors: the shared sentence (src/settle-first-copy.js), whole.
  const settleNoteHtml = SETTLE_FIRST_SENTENCE ? `
        <p id="hm-settle-note" class="hm-note">${SETTLE_FIRST_SENTENCE}</p>` : "";
  const viaPow = Number(served.viaProofOfWork) || 0;
  const rails = railsByVolume(stats);
  // One noun on every surface: the x402 chains, plus Tempo over MPP when it is
  // on. "N rails" counted Tempo as a chain beside copy that said N-1 chains.
  // The x402 chains the 402 offers right now when the server says (the "/"
  // route passes /api/rails "offered"); the static list only for a caller
  // that does not. Zero offered leaves the count out rather than claim it.
  const liveChains = chainsOffered === undefined ? liveRails().length : Number(chainsOffered) || 0;
  const tempoLive = rails.length > liveRails().length;
  const railCountLabel = liveChains > 0 ? `${liveChains} chain${liveChains === 1 ? "" : "s"}${tempoLive ? " + Tempo" : ""} live` : tempoLive ? "Tempo live" : "";
  // The chains the router can pay an outside seller on right now: its map
  // plus the EVM chains SOR_EVM_CHAINS lists.
  const routerChains = routerPayChains();

  const canonical = baseUrl + "/";
  // Title <= 60 and description 120 to 155 (the shell trims, but the homepage
  // snippet is written to fit so nothing is cut). Counts stay evergreen; the
  // title is the lead's own words (src/positioning.js LEAD_TITLE).
  const title = LEAD_TITLE;
  // The exact live count (fmtNum(count)) stays out of the snippet on purpose: marketing counts are evergreen.
  const description = homeDescription({ receipts, mpp, credits });
  // The people's door sells reports and monitors by card: only where this server can.
  const onSaleByCard = cardReportsOnSale();

  const orgLd = siteOrgLd(baseUrl);
  const websiteLd = { "@type": "WebSite", "@id": `${baseUrl}/#website`, name: brandName(), ...(isHostedService() ? { alternateName: ["Agent402.Tools", "Agent402 Tools", "Agent402 - applied layer of Agentic Finance"] } : {}), url: baseUrl, publisher: { "@id": `${baseUrl}/#organization` }, description: "The applied layer of Agentic Finance: open index, Smart Order Router and on-chain ranking for agents paying and getting paid over x402 and MPP.", about: { "@type": "DefinedTerm", name: "Agentic Finance", alternateName: "AIFI", url: `${baseUrl}/agentic-finance` }, potentialAction: { "@type": "SearchAction", target: `${baseUrl}/api/find?q={search_term_string}`, "query-input": "required name=search_term_string" } };
  const appLd = { "@type": "SoftwareApplication", "@id": `${baseUrl}/#app`, name: "Agent402", url: baseUrl, applicationCategory: "DeveloperApplication", operatingSystem: liveRails().map((r) => r.name).join(", "), license: "https://www.gnu.org/licenses/agpl-3.0.html", description: `Open-source, self-hostable payment and trust layer for agentic commerce over x402 and MPP: x402 settlement after a successful answer, refunds on chain proof, an open index of outside x402 sellers and a Smart Order Router, with 500+ ready tools on the same rails, multi-tool skill packs among them.`, offers: { "@type": "AggregateOffer", offerCount: String(count), lowPrice: String(minPriceUsd(catalog)), highPrice: maxPriceUsd(catalog).toFixed(2), priceCurrency: "USD", description: `Per-call micropayments in USDC and USDG across ${liveRails().length} chains, free with proof-of-work, or by card: finished reports ${usd0(CARD_LO)} to ${usd0(CARD_HI)}, monitors ${usd0(MON_USD)} a month` } };
  const surfacesLd = { "@type": "ItemList", "@id": `${baseUrl}/#surfaces`, name: "Free x402 discovery primitives", itemListElement: [
    { "@type": "ListItem", position: 1, name: "Find - resolve a task to the best-matching tool", url: `${baseUrl}/api/find` },
    { "@type": "ListItem", position: 2, name: "Route - Smart Order Router across every x402 seller", url: `${baseUrl}/api/route` },
    { "@type": "ListItem", position: 3, name: "Leaderboard - on-chain ranking by USDC settled volume", url: `${baseUrl}/api/leaderboard` },
    { "@type": "ListItem", position: 4, name: "Marketplace - every indexed seller, tool count, network, health", url: `${baseUrl}/marketplace` },
  ] };
  // Four questions, each a short answer: selling, card reports and failed
  // reports are answered by the sections above, the rest by /faq.
  const faqs = [
    { q: "What is agentic finance?", a: "Agentic finance (AIFI for short) is software agents paying and getting paid on their own: finding a service, paying per request from their own wallet over open protocols such as x402 and MPP, and keeping the receipt. Agent402 is its applied layer: the tools agents buy, the index and router that find a seller, and the tollbooth that lets a site charge agents. Full explainer at /agentic-finance." },
    { q: "How does an agent call a model?", a: `POST ${METERED_WIRES[0].path} with a model and your messages, no API key and no account (the Anthropic Messages and OpenAI Responses wires have metered routes too). ${meteredQuoteSentence().replace(/`/g, "")} Model-backed: third-party models answer. ${flatTiersLine().replace(/`/g, "")}` },
    { q: "Do I need a wallet to try it?", a: `No. The tools on the free tier, marked computePayable on /api/pricing, are payable in compute: your own machine solves a single-use, slug-scoped sha256 proof-of-work instead of paying, which costs ${powCostPhrase()}. Every other tool is paid per call${credits ? ", by card with prepaid credits or from a wallet," : ","} and quotes its price in the 402 challenge before anything is charged.` },
    { q: "Is it open source, and can I run my own?", a: "Yes. The server is AGPL-3.0 and self-hostable; the client SDK, MCP connector and tollbooth packages are MIT. Clone it and run FREE_MODE=true npm start to serve the catalog as an HTTP API plus MCP with no payments; a tool that calls a third-party API answers 503 until you set that provider's key." },
  ];
  const faqLd = { "@type": "FAQPage", "@id": `${baseUrl}/#faq`, mainEntity: faqs.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };

  const extraCss = `${PAID_ASSEMBLY_CSS}
/* The start band: the figures as one row, then the live panel across the full
   width. Side by side, the panel stood beside a figure row a fifth its height. */
.hm-hero { display: grid; grid-template-columns: minmax(0,1fr); gap: var(--sp-6); align-items: start; }
/* The hero uses the page's width: the pay doors span it; the reading lines keep a measure. */
.hm-live-stats { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: var(--sp-3) var(--sp-2); padding: var(--sp-4) var(--sp-5) var(--sp-3h); border-top: 1px solid rgba(255,255,255,.07); }
.hm-live-stats[hidden] { display: none; }
.hm-own { display: grid; grid-template-columns: repeat(3, auto); justify-content: start; gap: var(--sp-4) var(--sp-7); }
/* The two pay doors read as a pair: heading, one short paragraph, the action row pinned to the bottom.
   One door (credits not on sale) takes the row; on a phone they stack. */
.hm-paydoor { padding: var(--sp-4h) var(--sp-4h); display: flex; flex-direction: column; gap: var(--sp-2); }
.hm-paydoor-h { font-weight: 700; font-size: var(--fs-xl); line-height: 1.2; letter-spacing: -.01em; margin: 0; color: var(--ink); }
.hm-paydoor p { margin: 0; font-size: var(--fs-base); line-height: 1.55; color: var(--muted); text-wrap:wrap; }
.hm-paydoor-act { margin-top: auto; display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2) var(--sp-4); padding-top: var(--sp-1); }
.hm-paydoor-act .btn { min-height: 48px; justify-content: center; }
.hm-act { color: var(--ink); text-decoration: none; border-bottom: 1px solid var(--accent); }
.hm-act:hover { color: var(--accent); }
@media (max-width: 600px) { .hm-paydoor-act .btn { flex: 1 1 auto; } }
@media (min-width: 601px) and (max-width: 900px) { .hm-own { grid-template-columns: repeat(var(--hm-own-n), auto); justify-content: space-between; column-gap: var(--sp-4h); } }
.hm-own-fig { display: flex; flex-direction: column; gap: var(--sp-1); text-decoration: none; min-width: 0; }
.hm-own-v { font-weight: 500; font-size: var(--fs-2xl); line-height: 1; letter-spacing: -.03em; color: var(--ink); font-variant-numeric: tabular-nums; white-space: nowrap; }
.hm-own-l { font-family: var(--font-mono); font-size: var(--fs-2xs); letter-spacing: .12em; text-transform: uppercase; color: var(--faint); white-space: nowrap; }
.hm-own-fig:hover .hm-own-l { color: var(--accent); }
.hm-card { border-radius: var(--radius); background: var(--card); border: 1px solid var(--hairline); box-shadow: inset 0 1px 0 var(--card-inset), 0 1px 2px rgba(0,0,0,.08); }
.hm-milled { border-radius: var(--radius); background: var(--milled-bg); border: 1px solid var(--milled-border); box-shadow: inset 0 1px 0 var(--card-inset), inset 0 -1px 0 rgba(0,0,0,.06), var(--shadow-lg); }
.hm-obsidian { border-radius: var(--radius); background: var(--obsidian-bg); color: var(--on-panel); border: 1px solid var(--obsidian-border); box-shadow: inset 0 1px 0 rgba(255,255,255,.10), 0 18px 40px rgba(0,0,0,.22); }
.hm-kicker { font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--accent); margin-bottom: var(--sp-3); }
.hm-h2 { font-weight:700; font-size: var(--fs-3xl); line-height: 1.05; letter-spacing: -.03em; margin: 0; color: var(--ink); text-wrap: wrap; }
.hm-lede { font-size: var(--fs-lg); line-height: 1.55; color: var(--muted); font-weight: 300; }
/* The headline breaks between its two sentences where both do not fit on one line. */
.hm-h1-s { display: inline-block; }
.hm-note { margin: -12px 0 0; font-size: var(--fs-sm); line-height: 1.5; color: var(--muted); max-width: var(--measure); }
.hm-claim { padding: var(--sp-5) var(--sp-5); display: flex; flex-direction: column; gap: var(--sp-2); }
.hm-claim h3 { font-weight: 600; font-size: var(--fs-lg); line-height: 1.3; letter-spacing: -.01em; margin: 0; color: var(--ink); text-wrap: balance; }
.hm-claim p { font-size: var(--fs-md); line-height: 1.55; color: var(--muted); margin: 0; font-weight: 300; text-wrap:wrap; }
.hm-claim a { display: inline-flex; align-items: flex-end; min-height: 24px; margin-top: auto; font-family: var(--font-mono); font-size: var(--fs-xs); color: var(--ink); text-decoration: none; border-bottom: 1px solid var(--dash); align-self: flex-start; white-space: nowrap; }
.hm-door { padding: var(--sp-6); display: flex; flex-direction: column; gap: var(--sp-4); }
.hm-door p { margin: 0; font-size: var(--fs-base); line-height: 1.55; font-weight: 400; text-wrap:wrap; }
.hm-door .hm-door-act { margin-top: auto; display: flex; flex-wrap: wrap; gap: var(--sp-2); padding-top: var(--sp-1); }
.hm-door-agents p { color: var(--on-panel-soft); }
.hm-door-agents strong { color: var(--on-panel); font-weight: 600; }
.hm-door-people p { color: var(--muted); }
.hm-door-people strong { color: var(--ink); font-weight: 600; }
/* The right column holds the people card and the weather card beside the agents card. From 1024px the agents card takes the
   wider column, so the two columns run to about one height, and the last card of the right column takes what is left, so
   neither column ends in a blank block. */
.hm-door-side .hm-card { padding-top: var(--sp-5); padding-bottom: var(--sp-5); }
.hm-door-side { display: flex; flex-direction: column; gap: var(--sp-4h); min-width: 0; }
@media (min-width: 1024px) {
  .hm-doors.ml-grid.ml-grid-2 { grid-template-columns: minmax(0, 1.2fr) minmax(0, .8fr); }
  .hm-door-side > .hm-door:last-child { flex-grow: 1; }
}
.hm-door-people .hm-door-act { margin-top: 0; }
.hm-door .ml-ticks { margin: 0; }
.hm-marks { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-1) var(--sp-3h); margin-top: var(--sp-4h); color: var(--muted); }
.hm-marks a { color: var(--muted); display: inline-flex; align-items: center; min-height: 24px; box-sizing: border-box; padding: var(--sp-0h) var(--sp-2); margin-block: -1px; border: 1px solid var(--hairline); font-family: var(--font-mono); font-size: var(--fs-xs); text-decoration: none; white-space: nowrap; }
.hm-marks a:hover { color: var(--ink); }
.hm-marks .hm-marks-k { font-family: var(--font-mono); font-size: var(--fs-xs); color: var(--faint); letter-spacing: .14em; text-transform: uppercase; }
@media (max-width: 900px) { .hm-hero { grid-template-columns: minmax(0,1fr) !important; } .hm-h2 { font-size: var(--fs-2xl); } }
@media (max-width: 600px) { .hm-live-stats, .hm-own { grid-template-columns: 1fr 1fr !important; } .hm-own { column-gap: var(--sp-2); } .hm-own-l { letter-spacing: .08em; } .hm-live-tail { display: none; } .hm-ptable a { flex-wrap: wrap; } .hm-ptable a > span { white-space: nowrap; } }
/* On a phone a route wider than its row (POST /v1/metered/chat/completions at 360px) takes a second line instead of
   being clipped by the list's rounded box; a route that fits stays on one line. */
@media (max-width: 600px) { .hm-ptable a > span:first-child { white-space: normal; min-width: 0; overflow-wrap: anywhere; } }
/* At 360px the longest route fits its row on one line a size down with tighter sides; narrower than that it wraps. */
@media (max-width: 389px) { .hm-ptable { font-size: var(--fs-xs) !important; } .hm-ptable a { padding-left: var(--sp-3) !important; padding-right: var(--sp-3) !important; } }
`;

  // The networks as one compact row of plain-text chips, each to that chain's
  // page; a network is named, never drawn with its owner's logo.
  const railMarksHtml = CHAIN_ORDER.map(([slug, name, noPage]) =>
    (noPage ? `<span>${esc(name)}</span>` : `<a href="/${slug}" title="${esc(chainChipTitle(name))}">${esc(name)}</a>`)
  ).join("");
  // Tempo is NOT an x402 rail (no facilitator settles it - it rides its own
  // MPP relay, see src/mpp-tempo.js), so it never joins the marks above.
  const tempoMarkHtml = tempoEnabled()
    ? `<a href="/what-is-mpp" title="Tempo native MPP settlement">Tempo</a>`
    : "";
  // Lightning (src/lightning-pay-copy.js) beside the chains while any of its
  // wires is on; null, and nothing here names it, while every wire is off.
  const lightning = lightningListing();
  const lightningMarkHtml = lightning ? `<a href="${LIGHTNING_DOCS_PATH}" title="${esc(lightning.chipTitle)}">Lightning</a>` : "";

  const claimsHtml = whyHomeClaims({ mpp }).map((c) =>
    `<div class="hm-card hm-claim" id="why-${esc(c.id)}"><h3>${esc(c.t)}</h3><p>${esc(c.s)}</p>${c.note ? `<p class="hm-claim-note">${esc(c.note)}</p>` : ""}<a href="${esc(c.link[0])}">${esc(c.link[1])} &rarr;</a></div>`
  ).join("");

  const faqHtml = faqs.map((f) =>
    `<details style="border-bottom:1px solid var(--hairline);"><summary style="list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:var(--sp-4);padding:var(--sp-4h) 0;"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0;color:var(--ink);">${esc(f.q)}</h3><span class="ml-faq-mark" style="font-family:var(--font-mono);font-weight:400;font-size:var(--fs-lg);color:var(--accent);line-height:1;flex:none;">+</span></summary><p style="font-size:var(--fs-base);line-height:1.65;color:var(--muted);margin:0;padding:0 0 var(--sp-4h);max-width:var(--measure);font-weight:300;">${esc(f.a)}</p></details>`
  ).join("");

  const panelLink = 'style="color:var(--on-panel);text-decoration:none;border-bottom:1px solid var(--panel-rule-2);"';
  const rowStyle = 'style="display:flex;justify-content:space-between;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4);border-bottom:1px solid rgba(255,255,255,.07);text-decoration:none;color:var(--on-panel-soft);"';
  const priceStyle = 'style="color:var(--accent-lit);white-space:nowrap;"';

  // The featured product: many sites ranked by weather risk in one call, then the other jobs on /weather, each with its price.
  const wxLead = weatherLead(catalog);
  const [wxFirst, ...wxRest] = weatherJobs(catalog);
  const wxRows = wxLead && wxFirst ? [{ id: wxFirst.id, h: `Up to ${wxLead.maxSites} sites`, price: wxLead.price }, ...wxRest] : [];
  const weatherCardHtml = wxRows.length ? `<div class="hm-card hm-door hm-door-people" id="hm-weather">
      <h2 class="hm-h2">${esc(WEATHER_LEAD_HEADING)}.</h2>
      <div class="hm-ptable" style="font-family:var(--font-mono);display:flex;flex-direction:column;border:1px solid var(--hairline);border-radius:var(--radius);overflow:hidden;font-size:var(--fs-sm);">
        ${wxRows.map((j, i) => `<a href="${WEATHER_PATH}#${esc(j.id)}" style="display:flex;justify-content:space-between;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4);${i < wxRows.length - 1 ? "border-bottom:1px solid var(--hairline);" : ""}text-decoration:none;color:var(--ink);"><span>${esc(j.h)}</span><span style="color:var(--accent);white-space:nowrap;">${esc(j.price)}</span></a>`).join("\n        ")}
      </div>
      <div class="hm-door-act"><a class="btn btn-secondary btn-sm" href="${WEATHER_PATH}">Rank your sites</a></div>
    </div>` : "";

  const body = `
<header class="hm-head" style="position:relative;overflow:hidden;">
  <div class="hm-head-in" style="max-width:1180px;margin:0 auto;padding:var(--sp-9) var(--sp-6) var(--sp-7);position:relative;">
    <div class="ml-stagger hm-head-text" style="display:flex;flex-direction:column;gap:var(--sp-5);">
        <h1 class="ml-hero-h1" style="font-family:var(--font-display);font-weight:400;letter-spacing:-.01em;font-size:var(--fs-hero);line-height:.98;margin:0;color:var(--ink);text-wrap:balance;">${LEAD_H1.split(/(?<=\.) /).map((x) => `<span class="hm-h1-s">${esc(x)}</span>`).join(" ")}</h1>
        <p id="hm-plain" style="margin:0;font-size:var(--fs-xl);line-height:1.4;font-weight:500;color:var(--ink);text-wrap:wrap;">${esc(plainLine({ cards: credits }))}</p>
        <p class="hm-lede" id="hm-lead" style="margin:0;">${leadHtml}</p>
        <p id="hm-pay-plain" style="margin:0;font-size:var(--fs-base);line-height:1.55;color:var(--ink);text-wrap:wrap;">${esc(plainPayLine({ cards: credits }))}</p>
        <div class="hm-paydoors ml-grid ml-grid-2">
          ${cardDoorHtml}
          ${walletDoorHtml}
        </div>
        <p class="hm-support" style="margin:0;font-size:var(--fs-sm);line-height:1.5;color:var(--muted);">${payHtml}</p>${settleNoteHtml}${aws ? `
        <p id="hm-pay-aws" style="margin:-12px 0 0;font-size:var(--fs-sm);line-height:1.5;color:var(--muted);">Or pay <a href="${esc(aws.guidePath)}" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--dash);white-space:nowrap;">on your AWS bill</a> through AWS Marketplace.</p>` : ""}
        <div class="ml-items" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);gap:var(--sp-2) var(--sp-4h);align-items:center;">
          ${railCountLabel ? `<span style="display:inline-flex;align-items:center;gap:var(--sp-2);white-space:nowrap;"><span class="ml-dot"></span>${railCountLabel}</span>` : ""}
          <span style="white-space:nowrap;">open source</span>
          <a id="hm-new-here" href="${NEW_HERE_HREF}" class="ml-tap-up" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--dash);white-space:nowrap;">${esc(NEW_HERE_LABEL)}</a>
        </div>
    </div>
  </div>
</header>
<section class="hm-start" aria-label="How to start" style="max-width:1180px;margin:0 auto;padding:0 var(--sp-6);">
    <div class="hm-hero">
      <div style="display:flex;flex-direction:column;gap:var(--sp-5);min-width:0;">
        ${proofHtml}
      </div>

      <div class="hm-obsidian receipt" style="overflow:hidden;padding-bottom:var(--sp-5);">
        ${/* The live view is the hosted service's own: a copy links its own payments instead. */ isHostedService(baseUrl) ? `<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:var(--sp-1) var(--sp-3);padding:var(--sp-3) var(--sp-4);border-bottom:1px solid rgba(255,255,255,.07);">
          <span style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--on-panel-dim);display:inline-flex;align-items:center;gap:var(--sp-2);min-width:0;"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--accent-lit);flex:none;"></span><span class="hm-live-h" style="white-space:nowrap;">live · every x402 and MPP payment<span class="hm-live-tail"> we see on chain</span></span></span>
          <a href="https://live.agent402.tools" style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent-lit);text-decoration:none;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;margin:-12px -12px -12px 0;" aria-label="Open the live view full screen" title="Full screen">↗</a>
        </div>
        ${liveEmbed
          ? `<link rel="preconnect" href="https://live.agent402.tools"><iframe id="hm-live" src="https://live.agent402.tools/embed" loading="lazy" title="Live x402 and MPP payments, read from the chain" style="display:block;width:100%;height:400px;border:0;background:var(--panel);"></iframe>`
          : `<a id="hm-live-link" href="https://live.agent402.tools" style="display:flex;align-items:center;justify-content:center;height:400px;background:var(--panel);color:var(--accent-lit);font-family:var(--font-mono);font-size:var(--fs-sm);text-decoration:none;">watch every x402 and MPP payment, live ↗</a>`}` : `<a id="hm-own-payments" href="/revenue" style="display:flex;align-items:center;justify-content:center;height:160px;background:var(--panel);color:var(--accent-lit);font-family:var(--font-mono);font-size:var(--fs-sm);text-decoration:none;">payments on this server →</a>`}
        ${/* Another operator's page reads no figures from this service: its visitors' browsers would call our host. */ isHostedService(baseUrl) ? `<div class="hm-live-stats" id="hm-live-stats" hidden>
          <div class="ml-meta" style="grid-column:1/-1;font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--on-panel-dim);"><span>whole x402 + MPP ecosystem</span><span>last hour</span></div>
          ${[["hm-live-n", "payments"], ["hm-live-usd", "settled"], ["hm-live-buyers", "paying agents"], ["hm-live-pm", "per minute"]].map(([id, label]) => `<div><div id="${id}" style="font-weight:500;font-size:var(--fs-2xl);letter-spacing:-.03em;color:var(--on-panel);font-variant-numeric:tabular-nums;"></div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--on-panel-faint);margin-top:var(--sp-1);white-space:nowrap;">${label}</div></div>`).join("")}
        </div>` : ""}
        <div style="padding:var(--sp-3h) var(--sp-5) var(--sp-4);border-top:1px solid rgba(255,255,255,.07);display:flex;flex-direction:column;gap:var(--sp-3);">
          <div class="ml-items" style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--on-panel-faint);gap:var(--sp-1) var(--sp-4);">${verifyLink}<span>+ <strong id="hm-freepow" style="color:var(--on-panel-soft);font-weight:500;">${fmtNum(viaPow)}</strong> free calls via proof-of-work</span></div>
        </div>
      </div>
    </div>
</section>
${FOLD_MARKER}

<section style="max-width:1180px;margin:0 auto;padding:0 var(--sp-6) var(--sp-4h);">
  <div class="hm-doors ml-grid ml-grid-2 ml-grid-wide">
    <div class="hm-obsidian hm-door hm-door-agents on-panel">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--on-panel-dim);">For agents</div>
      <h2 class="hm-h2" style="color:var(--on-panel);">Find a tool, pay per call, get JSON.</h2>
      <p><strong>One free call</strong> finds <a href="/guides/one-api-for-search-screenshots-pdf-ocr" ${panelLink}>the tool for any task</a>. ${credits ? "<a href=\"/pay-per-call-api\" " + panelLink + ">Pay by card</a> with <strong>prepaid credits</strong>, or in" : "<a href=\"/pay-per-call-api\" " + panelLink + ">Pay per request</a> in"} <strong>${esc(RAILS_SHORT)}</strong>${mpp || isHostedService(baseUrl) ? `, or over <strong>MPP</strong>${tempoMarkHtml ? ", natively on Tempo" : ""}` : ""}.${lightning ? ` ${lightning.home(panelLink)}` : ""}${credits ? "" : " <strong>No API key.</strong>"}</p>
      ${codeBlock(`<span style="color:var(--on-panel-faint);"># find the tool for a task: its input schema and its price (free)
</span>curl "${esc(baseUrl)}/api/find?q=whois+lookup"
<span style="color:var(--on-panel-faint);"># or connect any MCP client to
</span>${esc(baseUrl)}/mcp`, { label: "terminal", name: "the first call", html: true, wrap: true })}
      <p>Machines read <a href="/llms.txt" ${panelLink}>llms.txt</a>, <a href="/openapi.json" ${panelLink}>openapi.json</a> and <a href="/.well-known/x402" ${panelLink}>.well-known/x402</a>. Set up <a href="/paid-mcp-tools" ${panelLink}>${creditsConnectorOn() ? "our connector for Claude" : "paid MCP tools"}</a> or <a href="/guides/agent-hosts" ${panelLink}>any host</a>.</p>
      <div class="hm-ptable" style="font-family:var(--font-mono);display:flex;flex-direction:column;border:1px solid rgba(255,255,255,.08);border-radius:var(--radius);overflow:hidden;font-size:var(--fs-sm);">
        <a href="/tools/v1-chat-metered" ${rowStyle}><span>POST /v1/metered/chat/completions</span><span ${priceStyle}>from ${esc(slugPrice(tools, "v1-chat-metered"))}</span></a>
        <a href="/api/find?q=whois" ${rowStyle}><span>GET /api/find?q=</span><span ${priceStyle}>free</span></a>
        <a href="/tools/answer" ${rowStyle}><span>GET /api/answer</span><span ${priceStyle}>${esc(slugPrice(tools, "answer"))}</span></a>
        <a href="/guides/smart-order-router" ${rowStyle}><span>POST /api/route/execute</span><span ${priceStyle}>from ${esc(slugPrice(tools, "route-execute"))}</span></a>
        <a href="/tools/bestsellers" ${rowStyle}><span>GET /api/bestsellers</span><span ${priceStyle}>${esc(slugPrice(tools, "bestsellers"))}</span></a>
        <a href="/pricing" style="display:flex;justify-content:space-between;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4);text-decoration:none;color:var(--on-panel-soft);"><span>GET /api/&lt;tool&gt;</span><span ${priceStyle}>from $${esc(String(minPriceUsd(catalog)))}</span></a>
        ${decideLive() ? decideRowHtml() : ""}
      </div>
      <p><strong>Pure-CPU tools are free:</strong> your machine solves a short proof-of-work instead of paying.</p>
      <div class="hm-door-act"><a class="btn btn-secondary btn-sm" href="/playground">Try them in the playground</a><a class="btn btn-secondary btn-sm" href="/docs">Read the docs</a></div>
    </div>
    <div class="hm-door-side">
    ${onSaleByCard ? `<div class="hm-milled hm-door hm-door-people">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--faint);">For people</div>
      <h2 class="hm-h2">A cited report, by card.</h2>
      <p>Built from live data, with <strong>a PDF and data tables</strong>. <strong>No account</strong>.</p>
      <div class="hm-ptable" style="font-family:var(--font-mono);display:flex;flex-direction:column;border:1px solid var(--hairline);border-radius:var(--radius);overflow:hidden;font-size:var(--fs-sm);background:var(--card);">
        ${[["research", "Deep research"], ["dossier", "Company dossier"], ["fund-report", "Fund 13F report"], ["domain-audit", "Domain security audit"]]
          .map(([product, label]) => `<a class="hm-prow" data-product="${esc(product)}" href="/reports" style="display:flex;justify-content:space-between;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4);border-bottom:1px solid var(--hairline);text-decoration:none;color:var(--ink);"><span>${esc(label)}</span><span style="color:var(--accent);white-space:nowrap;">${esc(cardPrice(product))}</span></a>`)
          .join("\n        ")}
        ${monitorSalesEnabled() ? `<a class="hm-prow" data-product="monitor" href="/monitors" style="display:flex;justify-content:space-between;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4);text-decoration:none;color:var(--ink);"><span>Monitor a target</span><span style="color:var(--accent);white-space:nowrap;">${esc(monitorPrice())}/mo</span></a>` : ""}
      </div>
      <ul class="ml-ticks">
        <li>A failed report is refunded to your card automatically.</li>
        ${monitorSalesEnabled() ? `<li>A monitor re-checks its target on a schedule and emails up to ${MAX_FULL_PER_SUB_30D} fresh reports in any 30 days.</li>
        <li>Cancel anytime from its emails.</li>` : ""}
      </ul>
      <div class="hm-door-act"><a class="btn btn-secondary btn-sm" href="/reports">Browse reports</a>${monitorSalesEnabled() ? '<a class="btn btn-secondary btn-sm" href="/monitors">See monitors</a>' : ""}</div>
    </div>` : ""}
    ${weatherCardHtml}
    </div>
  </div>
</section>

${paidAssemblySection({ credits, receipts })}

<section id="why" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;scroll-margin-top:90px;">
  <h2 class="hm-h2" style="margin:0 0 var(--sp-5);">Why pay here.</h2>
  <div class="hm-claims ml-grid">${claimsHtml}</div>
  <div class="hm-marks"><span class="hm-marks-k">settles on</span>${railMarksHtml}${tempoMarkHtml}${lightningMarkHtml}</div>
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);margin-top:var(--sp-4h);"><a href="/docs#why" style="display:inline-flex;align-items:flex-end;min-height:24px;color:var(--ink);text-decoration:none;border-bottom:1px solid var(--ink);padding-bottom:var(--sp-0h);white-space:nowrap;">all ${countWord(WHY_POINTS.length)} claims, with proof →</a></div>
</section>

<section id="sell" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <h2 class="hm-h2">Sell to agents.</h2>
  ${sectionMeta(["free listing", "nothing deducted", "buyer wallet → your wallet"], "margin:var(--sp-2) 0 var(--sp-3h);")}
  <p class="hm-lede ml-measure" style="margin:0 0 var(--sp-4h);text-wrap:wrap;">List an x402 API on the <a href="/marketplace" style="color:var(--ink);">open seller index</a> and the router can send you agents; it pays you on ${esc(routerChains.map(chainDisplayName).join(", "))}. Or charge AI crawlers per page with agent402-tollbooth.${tools.some((t) => t.slug === "demand-radar") ? ` The <a id="hm-demand" href="/tools/demand-radar" style="color:var(--ink);">demand report</a> shows what agents ask for.` : ""}</p>
  <div><a class="btn btn-secondary" href="/sell">List your API</a></div>
</section>

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  <h2 class="hm-h2" style="margin:0 0 var(--sp-5);">Questions.</h2>
  <div style="display:flex;flex-direction:column;gap:0;border-top:1px solid var(--hairline);">${faqHtml}</div>
  <p style="font-size:var(--fs-base);color:var(--muted);margin:var(--sp-4h) 0 0;">More on <a href="/faq" style="color:var(--accent);font-weight:500;font-family:var(--font-mono);">/faq</a> and <a href="/agentic-finance" style="color:var(--accent);font-weight:500;font-family:var(--font-mono);">/agentic-finance</a>.</p>
  ${STYLE_OPEN}section details > summary::-webkit-details-marker{display:none;} section details[open] .ml-faq-mark{transform:rotate(45deg);} .ml-faq-mark{transition:transform var(--dur-fast) ease;display:inline-block;}</style>
</section>

${ledgerFooterCompact()}

<script src="/js/home-hero.js"></script>
${paidAssemblyScript()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "", jsonLd: [orgLd, websiteLd, appLd, surfacesLd, faqLd], extraCss, body });
}

// The explorer page for a server's own EVM receiving wallet, by its primary
// network; "" when there is none to link.
const WALLET_EXPLORERS = { base: ["https://basescan.org", "Basescan"], "base-sepolia": ["https://sepolia.basescan.org", "Basescan (Sepolia)"] };
function walletRecordLink(stats) {
  const wallet = String(stats?.wallet || "");
  const ex = WALLET_EXPLORERS[String(stats?.payment?.network || stats?.network || "")];
  if (!ex || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) return "";
  return `<a href="${ex[0]}/address/${wallet}#tokentxns" class="ml-tap" style="color:var(--accent-lit);text-decoration:none;">verify on ${ex[1]} ↗</a>`;
}
