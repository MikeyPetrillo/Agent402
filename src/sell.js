// /sell: the seller front door. Two paths to get paid per call: list an
// existing x402 API on the open index (the five steps and the register form
// below), or tollbooth an existing site (/tollbooth).
//
// Commercial-sensitivity rule (same discipline as /api/stats' topPaidTools
// fix and sales-ledger.js's salesSummary contract): demand figures are the
// paid /api/bestsellers + /api/demand-radar reads, linked from the seller
// tools table. No tool slug is ever rendered next to a purchase count here.
//
// The register form reuses the exact id="list-api" markup + inline-script
// XSS posture from market-page.js (fetch → JSON → textContent only, never
// innerHTML) — real, tested, working functionality kept intact under the
// new visual treatment rather than dropped for a static curl example alone.
import { siteOrgLd } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { RAILS, RAILS_AMP, chainDisplayName } from "./rails.js";
import { reprobeLabel } from "./crawl-cadence.js";
import { routingProofSentence } from "./routing-proof.js";
import { OWNER_PROOF_HOW } from "./seller-owner-proof.js";
import { DISPATCH_REASONS } from "./dispatch-eligibility.js";
import { routerPayChains } from "./tools/route-execute.js";
import { sponsoredListingsEnabled, ADVERTISING_TERMS_PATH } from "./sponsored-switch.js";
import { sellerAdsShown } from "./sponsored-switch.js";
import { sellerAdsSellSection } from "./seller-ads-copy.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";

// The chains the router can pay an outside seller on, read from route-execute
// (its map plus the EVM chains SOR_EVM_CHAINS lists, fixed for the process): it pays on the chain the BUYER paid on, from that chain's spending
// wallet, and never bridges to a seller's other chain. This page said a router
// "settles with you on your chain" when a buyer paid on one you do not accept.
const ROUTER_PAY_CHAINS = routerPayChains().map(chainDisplayName);
const listJoin = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
const ROUTER_CHAIN_SENTENCE = `When the router buys from a seller to resell the result to an agent, it pays the seller on the chain the agent paid on, so it reaches you only on chains you accept; it holds spending wallets for ${listJoin(ROUTER_PAY_CHAINS)}.`;

import { REPO_URL } from "./repo-link.js";
import { proseHtml } from "./prose-html.js";
const REPO = REPO_URL;

const COSTS = [
  ["listing fee", "$0", "green"],
  ["cut of your sales", "0%", "green"],
  ["signup / account", "none", "ink"],
  ["review queue", "none", "ink"],
  ["who holds your funds", "you do", "ink"],
  ["you keep your paywall", "yes", "ink"],
  ["seller tools", "optional, paid", "ink"],
];

// Built per render: step 04 quotes routingProofSentence(), which reads the
// unproven-tier switches from env (never their figures).
const registerSteps = () => [
  ["01", "Serve a 402", "Answer HTTP 402 with your price, asset, network and payTo on each paid endpoint; any x402 middleware does this."],
  ["02", "Register the origin", "One POST to /api/index/register. No account and no review queue."],
  ["03", "Get crawled", `The crawler reads your manifest at once and again ${reprobeLabel()}. Your paid routes are checked separately and less often, never with a payment.`],
  ["04", "Get ranked", `The router shortlists tools by how well they match a task, so an accurate description wins. It buys from an outside seller only when the buyer asks (include: "external"). ${routingProofSentence()}`],
  ["05", "Get paid", "Buyers pay your wallet directly, in the asset and on the chains your 402 names. Settled Base USDC volume shows on the public on-chain leaderboard."],
];

const SURFACES = [
  ["Smart Order Router", "Ranks tools for a task; buys from outside sellers only on include: \"external\".", "/api/route"],
  ["Marketplace directory", "Every indexed seller, its tools, networks and health.", "/marketplace"],
  ["Per-chain market pages", "One page per settlement chain.", "/solana"],
  ["On-chain leaderboard", "Ranked by settled Base USDC and buyer diversity.", "/leaderboard"],
];

// New sellers: what each router verdict means and what the seller can do
// about it. The meaning column quotes the router's own reason text
// (src/dispatch-eligibility.js), so this page and a seller's /api/index
// verdict cannot word a reason differently. The settlement floor's figure is
// not typed on the page: it is a router setting (server config, readable in
// this repo), and a seller's own seller-trust answer carries its exact gate.
const NEW_SELLER_VERDICTS = [
  ["crawl_failed", "Serve your manifest, OpenAPI document or llms.txt at a public URL that answers with a parseable body. The next successful crawl restores routing; re-registering below crawls you now."],
  ["no_supported_route", "Advertise at least one chain the router pays on, alongside any others you support. The verdict at /api/index?seller=<your host> lists the chains it reads."],
  ["price_unknown", "Answer a bare unpaid request to every paid route with its 402, before you validate input. A route that needs a query parameter or a body still has to return its 402 to the crawler's empty probe, or no price can be read and the router never spends against an unknown one."],
  ["network_unknown", "Same fix: the paid route answered the probe with something other than a 402, so no chain was learned."],
  ["usdc_domain_mismatch", "Advertise the token's own EIP-712 name in the accept's extra (\"USD Coin\" for Base USDC). Until then no stock buyer can pay you, ours included."],
  ["gateway_rail_unsupported", "Nothing to fix: your batched rail works for buyers that speak it. To be routable today as well, add a second accept on the same chain signed under the token's own EIP-712 domain."],
  ["payment_method_unsupported", "Offer the standard exact scheme, where the buyer signs a USDC authorization and the facilitator settles it. A 402 that asks the buyer to send a transfer and prove it afterwards cannot be paid by a stock x402 buyer, ours included."],
  ["extension_unsupported", "Declare the payment-identifier extension as the spec defines it ({ info: { required: boolean } }) on an x402 v2 challenge, with a schema that admits the extension's id format, or mark it optional. Until then the router does not buy the route; buyers that can fill your declaration still pay you directly."],
  ["route_malformed", "Give each route as a path string, or a resource URL string or a resource object whose url is a string, so the crawler reads the path you serve."],
  ["url_template", "Serve concrete paths; the router never buys a templated path such as /items/{id}."],
  ["listed_only", "Nothing to fix on the listing: the router lists you and does not buy from you. Buyers can still find and pay you directly."],
  ["category_excluded", "Nothing to fix: the route stays listed, buyers can still call it directly, and your other routes are judged on their own."],
  ["people_data_delivered", "Nothing to fix on the listing: the router lists you and does not buy from you. Buyers can still find and pay you directly."],
  ["settlement_required", "If the verdict also carries unprovenTier: true, there is nothing to fix: you are callable now in the unproven lane, and payments from real outside buyers move you up."],
  ["settlement_self_funded", "Payments made with USDC your own paid wallet sent the payer are netted out. Only buyers' own money counts."],
  ["delivery_failing", "Recent paid calls from the router to you, for different requests, did not deliver. It tries you again once a paid call to you delivers or the memo of those calls expires; fix the failing route first."],
];

// Each answer stands alone (it is also the FAQPage JSON-LD text); `links`
// render under the visible answer only. While sponsored listings are on
// (src/sponsored-switch.js) the #earn answer names them, read through the
// same switch as the ad line; off, it says nothing of ads.
const faqs = (ads = sponsoredListingsEnabled(), sellerAds = sellerAdsShown()) => [
  { q: "What does it cost to list?", a: "Nothing. Listing is free, with no signup and no review queue, and nothing is deducted from your price: buyers pay your wallet directly." },
  { id: "earn", q: "How does Agent402 make money?", a: `Never from your sales: a buyer who pays you directly earns us nothing. We earn from our 500+ tools${ads ? ", labeled sponsored listings for tools sold through Agent402 in tool search," : ""}${sellerAds ? `${ads ? "" : ","} labeled ads that sellers buy for their own services,` : ""} and a disclosed resale spread when our router buys at your full advertised price. ${ads || sellerAds ? "An ad never changes the order of search results, and opting" : "Opting"} out of our buys never changes your ranking; we exclude ourselves from our own leaderboard.`, links: [[`${REPO}/blob/main/src/route-order.js`, "ranking: route-order.js"], [`${REPO}/blob/main/src/ledger-leaderboard.js`, "self-exclusion: ledger-leaderboard.js"], ...(ads || sellerAds ? [[ADVERTISING_TERMS_PATH, "advertising terms"]] : [])] },
  { q: "How do agents find my API?", a: "Through the four surfaces above. The router runs a tool from this catalog unless the buyer asks for an outside seller (include: \"external\"), and its ranking order is in the router guide. GET /api/index?seller=<your host> returns its verdict for your origin.", links: [["/guides/smart-order-router", "the router guide"]] },
  { q: "What if my site is not an API?", a: "Use agent402-tollbooth, open MIT middleware for Express, Next.js, Cloudflare Workers, a reverse proxy or WordPress. People browse normally; known bots get a 402 and either pay in USDC or solve a proof-of-work.", links: [["/guides/coinbase-business-get-paid-by-agents", "paid into an exchange business account?"]] },
  { q: "Which chains can I get paid on?", a: `Advertise whichever you support. Agent402 itself accepts ${RAILS.length} rails: ${RAILS_AMP}. ${ROUTER_CHAIN_SENTENCE} With the x402 exact scheme on EVM chains, the facilitator submits the transfer and pays its gas, so neither side needs the native token.` },
  { id: "floor", q: "What is the settlement floor, and how do I get over it?", a: "A minimum of settled payments from distinct outside payers, read on chain, before the router treats a seller as proven; your seller-trust answer carries the exact gate. Payments funded from the wallet you are paid at, or from our own wallets (probes, payability checks, router purchases), never count. Below it you are still paid through the unproven lane." },
  { id: "own-reputation", q: "Can I read my own reputation detail?", a: `Yes, free, once you prove you run the origin. ${OWNER_PROOF_HOW} Anyone else reads the same detail as a paid call.` },
  { id: "test", q: "Can I test my setup free?", a: "Yes. GET /api/index?seller=<your host> is free: it shows the routes, prices and chains the crawler read from you and the router's verdict for each chain, with the reason when it does not buy. To test an x402 client, point it at /x402-test: every refused payment names the field that was wrong and costs nothing, because an error status cancels an x402 settlement.", links: [["/x402-test", "x402 client test"]] },
  { id: "listed-not-routed", q: "Can I be listed but not bought from?", a: "Yes. Listing and routing are separate. Every origin whose x402 routes the crawler can read (from a manifest, an OpenAPI document or a registry listing) is listed, and agents can find and pay you directly. The router buys from an outside seller only when a buyer asks for one and the seller passes its checks, and your verdict says which. If you want to stay listed and never be bought from by the router, ask us: you stay in the index and your ranking does not change.", links: [["/company", "contact"]] },
  { id: "platform-hosts", q: "Can I list a workers.dev or other platform host?", a: "Yes. Each hostname under a shared platform domain such as workers.dev, vercel.app or up.railway.app is its own seller, listed and crawled on its own. When you move to your own domain, register it with \"replaces\" naming the old origin; the answer says whether your history carries over and, if not, what it needs." },
  { id: "retry", q: "Is a retried call charged twice?", a: "No. The router never signs a second payment for one call: any resend carries the same signed payment (with the same id when your 402 declares the payment-identifier extension), and an x402 exact payment settles at most once. Answer a repeated payment with your first answer." },
  { id: "mainnet", q: "Do you list testnet endpoints?", a: "No. The index lists mainnet payments only. A route offered only on testnet networks is not listed, and a registration with no mainnet route is answered with that reason. Keep a mainnet accept beside any testnet one and that route is listed." },
  { id: "seller-provided", q: "Why is my text under sellerProvided?", a: "Everything a seller writes, its descriptions, tags and field names included, is served in the sellerProvided envelope of /api/index, labeled as the seller's own words, so an agent reads it as data and never as an instruction. A payment address inside those words is shown as [address]. The fields beside it are values the index builds from what it verified: your host, each route's method and path, and the networks and payee addresses that check out. Your routes and prices are listed as before." },
  { q: "What happens if my endpoint goes down?", a: `If your site stops answering, the next read of it notices, your rolling health drops, and routing skips you until a read succeeds again; you stay listed. A paid route that stops answering while the site is up is noticed by a separate, slower check, and shows in your paywall readings. A new seller with no history starts at full health.` },
];

// The paid seller reads: demand, payability and the outside audit. Prices come
// from the catalog the server passes in, never typed.
const SELLER_TOOLS = [
  ["bestsellers", "What agents pay for on this catalog, ranked by buyers, sales or buyer diversity, with each tool's trend, read from our sales ledger."],
  ["demand-radar", "What agents asked this server for and did not find, ranked by cluster."],
  ["seller-payability", "Buys one call from your endpoint and reports every leg, from the 402 to the settlement receipt."],
  ["x402-audit", "Grades any x402 endpoint's payment security from the outside, without paying it."],
];

function costRow([label, value, tone]) {
  // The panel is obsidian in BOTH themes, so its accent text is --accent-lit,
  // the phosphor made for dark surfaces: light-mode --accent/--ok are the
  // deep greens for paper and read 2.5-3.5:1 here (rendered-contrast guard).
  const color = tone === "green" || tone === "accent" ? "var(--accent-lit)" : "var(--on-panel)";
  return `<tr style="border-bottom:1px solid var(--panel-rule);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-4h);color:var(--on-panel-faint);">${esc(label)}</th><td style="padding:var(--sp-3) var(--sp-4h);text-align:right;color:${color};font-weight:700;">${esc(value)}</td></tr>`;
}

const formHtml = `
  <div id="list-api" style="border:1px solid var(--hairline);border-top:none;background:var(--paper);padding:var(--sp-4h) var(--sp-4h);border-radius:var(--radius);">
    <div style="font-weight:800;font-size:var(--fs-base);margin-bottom:var(--sp-2);color:var(--ink);">Register in one call</div>
    <label for="reg-origin" style="display:block;font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);text-transform:uppercase;letter-spacing:.08em;margin-bottom:var(--sp-1);">Your API's origin or app path</label>
    <div style="display:flex;gap:var(--sp-2);">
      <input id="reg-origin" type="url" placeholder="https://api.example.com" style="flex:1;font-family:var(--font-mono);font-size:var(--fs-sm);padding:var(--sp-2) var(--sp-3);border:1px solid var(--hairline);background:var(--paper);color:var(--ink);">
      <button class="btn btn-primary btn-sm" id="reg-go">Submit</button>
    </div>
    <div id="reg-out" role="status" aria-live="polite" style="font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin-top:var(--sp-2);"></div>
    <p style="font-size:var(--fs-sm);line-height:1.5;color:var(--faint);margin:var(--sp-2) 0 0;">Speak MPP? Register on the <a href="/mpp-marketplace#list-api" style="color:var(--muted);">MPP marketplace →</a></p>
  </div>
  <script src="/js/reg-form.js"></script>`;

// The manifest the "What the crawler reads" section shows. scripts/test-sell-page.js
// parses the rendered copy with the crawler's own reader (normaliseManifestTools)
// and requires one listed route, so the example cannot drift from what is read.
export const MANIFEST_EXAMPLE_ORIGIN = "https://api.example.com";
export const MANIFEST_EXAMPLE = `{
  "x402Version": 2,
  "resources": [
    {
      "resource": "${MANIFEST_EXAMPLE_ORIGIN}/v1/quote",
      "method": "POST",
      "description": "Shipping quote for one parcel",
      "accepts": [
        {
          "scheme": "exact",
          "network": "eip155:8453",
          "amount": "10000",
          "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          "payTo": "0xYourWalletAddress",
          "maxTimeoutSeconds": 60,
          "extra": { "name": "USD Coin", "version": "2" }
        }
      ]
    }
  ]
}`;

// Each paragraph of the section, as plain text (rendered escaped).
export const MANIFEST_RULES = [
  "Serve a JSON manifest at /.well-known/x402 on the origin you register. The crawler reads its resources array (tools, endpoints, services, items and resourceCatalog are read the same way). Each entry is a route URL, or an object with resource (or url, endpoint, path), an optional method and description, and an accepts list in the shape your 402 returns: scheme, network, amount in the asset's base units, asset, payTo. A manifest for one route can carry resource and accepts at the top level, and x402Version is optional.",
  "Only routes on the origin you register are listed. An entry that names another host is skipped, so one site cannot list another's endpoints. If your paid API runs on a different host from your website, register that host as its own seller and serve its manifest there.",
  "With no manifest, the crawler reads /openapi.json, then /agents.json, when an operation carries a payment annotation or a public x402 registry already lists the origin, then /llms.txt list entries that are Markdown links to a route with a dollar price on the same line. The same origin rule applies to each. Every paid route should answer an unpaid request with its 402, which is where the crawler confirms the price and chain.",
];

// The price string for a catalog slug, or null when the catalog does not carry it (a
// render with no catalog, or a retired tool): the copy then omits the figure
// rather than quoting a stale one.
export function catalogPriceOf(catalog, slug) {
  for (const d of Object.values(catalog || {})) if (d && d.slug === slug && typeof d.price === "string") return d.price;
  return null;
}

export function sellPage(baseUrl, catalog = null) {
  const canonical = `${baseUrl}/sell`;
  const price = (slug) => catalogPriceOf(catalog, slug);
  const REGISTER_STEPS = registerSteps();
  const FAQS = faqs();
  const title = "Sell your API to AI agents - get paid USDC per call with x402";
  const description =
    "List your API on the open x402 index and get paid in USDC per call, straight to your wallet. Free listing, no signup, nothing deducted from your price. Or tollbooth a site so AI crawlers pay per page. See what agents already pay for.";

  const orgLd = siteOrgLd(baseUrl);
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Sell", "/sell"]]);
  const serviceLd = { "@type": "Service", "@id": `${canonical}#service`, name: "x402 seller listing and routing", provider: { "@id": `${baseUrl}/#organization` }, serviceType: "API monetization for AI agents", description: "Free listing on the open x402 index, with ranking in the Smart Order Router and a public on-chain leaderboard for Base USDC settlement. Buyers pay the seller's wallet directly; nothing is deducted from the seller's price.", areaServed: "Worldwide", offers: { "@type": "Offer", price: "0", priceCurrency: "USD", description: "Free listing, no signup, no commission deducted from seller revenue" } };
  const howToLd = { "@type": "HowTo", "@id": `${canonical}#howto`, name: "How to sell your API to AI agents with x402", description: "List an x402-native API on the open index so AI agents can discover it and pay per call in USDC.", totalTime: "PT15M", estimatedCost: { "@type": "MonetaryAmount", currency: "USD", value: "0" }, step: REGISTER_STEPS.map(([n, t, b], i) => ({ "@type": "HowToStep", position: i + 1, name: t, text: b })) };
  const faqLd = { "@type": "FAQPage", "@id": `${canonical}#faq`, mainEntity: FAQS.map(({ q, a }) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) };

  const extraCss = `
.sl-scroll{overflow-x:auto}
.sl-scroll table{min-width:640px}
table{border-collapse:collapse;width:100%}
.sl-details>summary{cursor:pointer;padding:var(--sp-3h) var(--sp-4h);font-weight:600;font-size:var(--fs-base);color:var(--ink)}
@media (max-width:420px){.sl-details>summary{padding:var(--sp-3h) var(--sp-3)}}
.sl-faq>summary{list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:var(--sp-4);padding:var(--sp-4h) 0}
.sl-faq>summary::-webkit-details-marker{display:none}
.sl-faq-mark{font-family:var(--font-mono);font-size:var(--fs-lg);color:var(--accent);line-height:1;flex:none;transition:transform var(--dur-fast) ease}
.sl-faq[open] .sl-faq-mark{transform:rotate(45deg)}
.sl-faq-src a{text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:3px;text-decoration-skip-ink:auto}
@media (max-width:900px){.sl-2col,.sl-hero{grid-template-columns:minmax(0,1fr)!important}}
`;

  const costsHtml = COSTS.map(costRow).join("");
  const registerStepsHtml = REGISTER_STEPS.map(([n, t, b]) =>
    `<li style="display:grid;grid-template-columns:52px 1fr;gap:var(--sp-3h);padding:var(--sp-4h) var(--sp-5);border-bottom:1px solid var(--hairline);"><span style="font-family:var(--font-mono);font-weight:700;font-size:var(--fs-sm);color:var(--accent);">${esc(n)}</span><div><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-2);color:var(--ink);">${esc(t)}</h3><p style="font-size:var(--fs-md);line-height:1.6;color:var(--muted);margin:0;">${proseHtml(b, esc)}</p></div></li>`
  ).join("");
  const surfacesHtml = SURFACES.map(([t, b, ref]) =>
    `<tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:700;padding:var(--sp-4) var(--sp-4h);color:var(--ink);width:220px;font-size:var(--fs-base);">${esc(t)}</th><td style="padding:var(--sp-4) var(--sp-4h);color:var(--muted);font-size:var(--fs-md);line-height:1.55;">${proseHtml(b, esc)}</td><td style="padding:var(--sp-4) var(--sp-4h);text-align:right;"><code style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--ink);background:var(--card-zebra);padding:var(--sp-1) var(--sp-2);white-space:nowrap;">${esc(ref)}</code></td></tr>`
  ).join("");
  const sellerToolsHtml = SELLER_TOOLS.map(([slug, what]) =>
    `<tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3h) var(--sp-4h);vertical-align:top;"><a href="/tools/${slug}" class="ml-tap-up" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);white-space:nowrap;">${esc(slug)}</a></th><td style="padding:var(--sp-3h) var(--sp-4h);color:var(--muted);font-size:var(--fs-md);line-height:1.5;">${esc(what)}</td><td style="padding:var(--sp-3h) var(--sp-4h);text-align:right;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);white-space:nowrap;vertical-align:top;">${price(slug) ? esc(price(slug)) : ""}</td></tr>`
  ).join("");
  const verdictsHtml = NEW_SELLER_VERDICTS.map(([code, todo]) =>
    `<tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;vertical-align:top;font-weight:400;padding:var(--sp-3h) var(--sp-4h);"><code style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--ink);background:var(--card-zebra);padding:var(--sp-1) var(--sp-2);white-space:nowrap;">${esc(code)}</code></th><td style="padding:var(--sp-3h) var(--sp-4h);color:var(--muted);font-size:var(--fs-sm);line-height:1.55;vertical-align:top;">${esc(DISPATCH_REASONS[code] || "")}</td><td style="padding:var(--sp-3h) var(--sp-4h);color:var(--ink);font-size:var(--fs-sm);line-height:1.55;vertical-align:top;">${proseHtml(todo, esc)}</td></tr>`
  ).join("");
  // Each answer is one click away; the #earn answer, which the cost panel
  // links, is served open.
  const faqHtml = FAQS.map(({ id, q, a, links }) =>
    `<article${id ? ` id="${id}"` : ""} style="border-bottom:1px solid var(--hairline);"><details class="sl-faq"${id === "earn" ? " open" : ""}><summary><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0;color:var(--ink);">${esc(q)}</h3><span class="sl-faq-mark" aria-hidden="true">+</span></summary><p style="font-size:var(--fs-base);line-height:1.65;color:var(--muted);margin:0;padding:0 0 var(--sp-5);">${proseHtml(a, esc)}</p>${links ? `<p class="ml-meta sl-faq-src" style="font-family:var(--font-body);font-size:var(--fs-sm);margin:-12px 0 0;padding:0 0 var(--sp-5);">${links.map(([href, label]) => `<span><a href="${esc(href)}"${href.startsWith("http") ? ' rel="noopener"' : ""} class="ml-tap" style="color:var(--muted);">${esc(label)} ${href.startsWith("http") ? "↗" : "→"}</a></span>`).join("")}</p>` : ""}</details></article>`
  ).join("");
  // Advertising a tool sold through Agent402 in tool search: one line, only
  // while sponsored listings are on (src/sponsored-switch.js). The scope is the
  // advertising terms' ("a tool sold through Agent402"), so the line is never
  // read as an ad for a seller's own indexed endpoint. The address is the one
  // /advertising-terms sends campaign questions to (COMPANY_MAILBOXES.operator).
  const adLine = sponsoredListingsEnabled()
    ? `\n  <p data-sell-ads class="ml-measure" style="font-size:var(--fs-md);line-height:1.6;color:var(--muted);margin:var(--sp-4) 0 0;">Advertise a tool sold through Agent402 in tool search: write to <a href="mailto:${esc(COMPANY_MAILBOXES.operator)}" style="color:var(--ink);">${esc(COMPANY_MAILBOXES.operator)}</a> (<a href="${ADVERTISING_TERMS_PATH}" style="color:var(--ink);">advertising terms</a>).</p>`
    : "";
  const h2 = (text, mb = 16) => `<h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 ${mb}px;color:var(--ink);">${text}</h2>`;

  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <div class="sl-hero" style="display:grid;grid-template-columns:1.1fr .9fr;gap:var(--sp-8);align-items:start;">
      <div>
        <h1 class="ml-h1-display">Sell your API to AI agents</h1>
        <p class="ml-measure" style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-6);">Answer 402 with your price, register your origin, and agents pay your wallet per call; to charge AI crawlers on a site instead, use the tollbooth.</p>
        <div style="display:flex;flex-wrap:wrap;gap:var(--sp-3);">
          <a class="btn btn-primary" href="#register">List an x402 API →</a>
          <a class="btn btn-secondary" href="/tollbooth">Tollbooth a site</a>
        </div>
      </div>
      <div style="border:1px solid var(--hairline);background:var(--panel);border-radius:var(--radius);">
        <div style="padding:var(--sp-3) var(--sp-4h);border-bottom:1px solid var(--panel-rule-2);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.08em;color:var(--on-panel-dim);">WHAT IT COSTS YOU</div>
        <table class="ml-kv" style="font-family:var(--font-mono);font-size:var(--fs-sm);"><tbody>${costsHtml}</tbody></table>
        <a href="#earn" style="display:block;padding:var(--sp-3) var(--sp-4h);border-top:1px solid var(--panel-rule-2);font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent-lit);text-decoration:none;">How we make money ↓</a>
      </div>
    </div>
  </div>
</header>

<section id="register" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">$ <code>POST /api/index/register</code></div>
  ${h2("Five steps, no account", 26)}
  <div class="sl-2col ml-pair ml-grid ml-grid-2">
    <ol style="margin:0;padding:0;list-style:none;background:var(--card);">${registerStepsHtml}</ol>
    <div style="background:var(--footer-bg);padding:var(--sp-5);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.14em;text-transform:uppercase;color:var(--faint);margin-bottom:var(--sp-3);">One-liner, from a shell</div>
      ${codeBlock(`curl -X POST \\
  https://agent402.tools/api/index/register \\
  -H 'content-type: application/json' \\
  -d '{"origin":"https://seller.example"}'`, { name: "the register call", html: true, wrap: true, style: "margin:0 0 var(--sp-4h)" })}
      ${formHtml}
    </div>
  </div>
</section>

<section id="manifest" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">$ <code>GET /.well-known/x402</code></div>
  ${h2("What the crawler reads", 16)}
  <p class="ml-measure" style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-5);">Your x402 manifest at <code>/.well-known/x402</code>, the routes on the origin you register and their 402s; never your keys or funds. <a href="/crawler" style="color:var(--ink);">The crawler page</a> lists every read.</p>
  <details class="sl-details" style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
    <summary>Manifest format, with an example</summary>
    <div class="sl-2col" style="display:grid;grid-template-columns:1fr 1fr;gap:var(--sp-6);align-items:start;padding:var(--sp-4h);border-top:1px solid var(--hairline);">
      <div>${MANIFEST_RULES.map((p) => `<p class="ml-measure" style="font-size:var(--fs-md);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4);">${proseHtml(p, esc)}</p>`).join("")}</div>
      ${codeBlock(MANIFEST_EXAMPLE, { label: "/.well-known/x402", name: "an example manifest", style: "margin:0" })}
    </div>
  </details>
</section>

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">$ <code>POST /api/route</code></div>
  ${h2("How buyers reach you", 0)}
  <p class="ml-measure" style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:var(--sp-2) 0 var(--sp-6);">Four places buyers find you; the router chooses among the sellers listed for the task.</p>
  <div class="sl-scroll ml-rowlist" style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
    <table style="font-size:var(--fs-md);"><tbody>${surfacesHtml}</tbody></table>
  </div>${adLine}
</section>
${sellerAdsSellSection(h2)}
<section id="new-sellers" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">$ <code>GET /api/index?seller=&lt;your host&gt;</code></div>
  ${h2("Listed, then paid")}
  <p class="ml-measure" style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-6);">Registering lists you at once. Router payment is the second gate, earned from real buyers past the <a href="#floor" style="color:var(--ink);">settlement floor</a> (see Get ranked); your seller-trust answer carries its exact gate.</p>
  <details class="sl-details" style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
    <summary>Router verdicts and what to do about each</summary>
    <div class="sl-scroll ml-rowlist" style="border-top:1px solid var(--hairline);">
      <table style="font-size:var(--fs-md);">
        <caption style="text-align:left;font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.14em;text-transform:uppercase;color:var(--faint);padding:var(--sp-3h) var(--sp-4h);border-bottom:1px solid var(--hairline);">If routerDispatchReason says</caption>
        <thead><tr style="border-bottom:1px solid var(--hairline);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);"><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">reason</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">what it means</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">what you can do</th></tr></thead>
        <tbody>${verdictsHtml}</tbody>
      </table>
    </div>
  </details>
</section>

<section id="seller-tools" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  ${h2("Seller tools", 26)}
  <div class="sl-scroll ml-rowlist" style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
    <table style="font-size:var(--fs-md);">
      <thead><tr style="border-bottom:1px solid var(--hairline);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);"><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">tool</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">what it reads</th><th scope="col" style="text-align:right;font-weight:700;padding:var(--sp-3) var(--sp-4h);">per read</th></tr></thead>
      <tbody>${sellerToolsHtml}</tbody>
    </table>
  </div>
</section>

<section id="faq" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  ${h2("Seller questions", 26)}
  <div style="display:flex;flex-direction:column;gap:0;border-top:1px solid var(--hairline);">${faqHtml}</div>
</section>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    activePath: "/sell",
    jsonLd: [orgLd, crumbs.ld, serviceLd, howToLd, faqLd],
    extraCss,
    body,
  });
}
