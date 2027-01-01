// /agentic-finance - the category page. "Agentic Finance (AIFI)" is the
// moniker Agent402 positions itself under: software agents that discover,
// price, pay for and get paid for services on their own, over open payment
// protocols (x402, MPP), with a wallet as the identity. This page DEFINES the
// term (DefinedTerm + Article + FAQPage JSON-LD, the same structured-data
// pattern the homepage and the what-is pages already carry) and places
// Agent402 as its applied layer, with every claim linked to a live surface.
// Same design system as what-is-mpp.js. No live counts baked into copy:
// evergreen "500+" only, per the project rule.
import { isHostedService } from "./operator-identity.js";
import { siteOrgLd } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { routingProofSentence } from "./routing-proof.js";
import { resolveRailCountTokens } from "./rails.js";
import { CARD_ART_VERSION } from "./brand-mark.js";
import { articleDates } from "./page-dates.js";
import { creditsSalesEnabled } from "./credits-sales.js";

// The one-sentence definition: the visible lede and the DefinedTerm description.
const DEFINITION = "Agentic Finance (AIFI) is software agents paying and getting paid on their own: per request, from a non-custodial wallet, over the open protocols x402 and MPP, with a verifiable receipt for each call.";

// The stack, the agentic payments / commerce distinction and what one purchase
// looks like on the wire live in the long-form post and the glossary; this page
// links them instead of retelling them.
const CARD_ANSWER = "Not to buy here: most paid tools also take a prepaid credits key, bought by card. ";
const FAQS = [
  { q: "Do agents need crypto to take part?", a: "{{card}}To pay over x402 or MPP, an agent needs a wallet holding a stablecoin (USDC, or USDG on Robinhood Chain, or a dollar token on Tempo) on a supported chain; on EVM chains the network fee is covered, so no other token is needed. Most pure-CPU tools are also payable with a proof-of-work solve instead of money." },
  { q: "Is it live today?", a: isHostedService() ? "Yes. Agent402 settles on {{railCount}} x402 chains plus Tempo over MPP, and every day we buy real tools ourselves over both protocols. The revenue page says where each figure comes from and links each chain to its public record." : "Yes. The networks this server accepts are listed in /.well-known/x402, and its settled payments are on the revenue page." },
];

// Where Agent402 sits: one row per thing a reader can do, each with its page.
const ROLES = [
  ["Buy tools", "500+ tools an agent pays for per call over x402 or MPP; the model-backed ones are marked as such.", [["/tools", "browse the catalog"]]],
  ["Buy reports", "Research, due-diligence and filing reports built from live data and cited to their sources.", [["/reports", "see the reports"]]],
  ["Route", `An open cross-seller index and a Smart Order Router that buys the result from the best seller and sells it to the agent. ${"{{routingProof}}"}`, [["/marketplace", "open the index"], ["/guides/smart-order-router", "how routing works"]]],
  ["Sell", "Put a price on your API or site with the open-source tollbooth; agents pay per request over both wires while people browse free.", [["/sell", "sell your API"]]],
  ["Prove", "Settlements by rail and wire, the on-chain seller leaderboard and uptime measured from outside, each page saying where its figures come from.", [["/revenue", "revenue"], ["/status", "status"]]],
];

export function agenticFinancePage(baseUrl) {
  // Rail counts resolve from the live offer at render (src/rails.js).
  const faqs = FAQS.map((f) => ({ ...f, a: resolveRailCountTokens(f.a.replace("{{card}}", creditsSalesEnabled() ? CARD_ANSWER : "")) }));
  const roles = ROLES.map(([h, p, links]) => [h, p.replace("{{routingProof}}", routingProofSentence()), links]);
  const canonical = `${baseUrl}/agentic-finance`;
  const title = "What is Agentic Finance (AIFI)? Agents that pay and get paid";
  const description =
    "Agentic Finance (AIFI) is the applied finance layer of agentic commerce: agents paying and getting paid on their own, per request, over x402 and MPP.";

  const orgLd = siteOrgLd(baseUrl);
  const termLd = { "@type": "DefinedTerm", "@id": `${canonical}#term`, name: "Agentic Finance", alternateName: "AIFI", description: DEFINITION, url: canonical, inDefinedTermSet: { "@type": "DefinedTermSet", "@id": `${baseUrl}/glossary#set`, name: "Agentic Finance (AIFI) glossary", url: `${baseUrl}/glossary` } };
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Agentic Finance (AIFI)", "/agentic-finance"]]);
  const articleLd = { "@type": "Article", "@id": `${canonical}#article`, headline: title, description, about: { "@id": `${canonical}#term` }, publisher: { "@id": `${baseUrl}/#organization` }, author: { "@id": `${baseUrl}/#organization` }, mainEntityOfPage: canonical, keywords: "agentic finance, AIFI, agentic commerce, agentic payments, x402, MPP, machine payments protocol, AI agents, pay-per-call, machine-to-machine payments" };
  const faqLd = { "@type": "FAQPage", "@id": `${canonical}#faq`, mainEntity: faqs.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };

  const extraCss = `
@media (max-width:900px){.af-row{grid-template-columns:minmax(0,1fr)!important;gap:var(--sp-1)!important}}
`;
  const link = (href, label) => `<a href="${href}" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">${esc(label)}</a>`;
  const rolesHtml = roles.map(([h, p, links]) =>
    `<div class="af-row" style="display:grid;grid-template-columns:200px minmax(0,1fr);gap:var(--sp-5);padding:var(--sp-4h) 0;border-bottom:1px solid var(--hairline);align-items:baseline;"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0;color:var(--ink);">${esc(h)}</h3><p class="ml-measure" style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0;">${esc(p)} ${links.map(([href, label]) => link(href, label)).join(" · ")}</p></div>`
  ).join("");
  const faqHtml = faqs.map((f) =>
    `<article style="padding:var(--sp-5) 0;border-bottom:1px solid var(--hairline);"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-2);color:var(--ink);">${esc(f.q)}</h3><p class="ml-measure" style="font-size:var(--fs-base);line-height:1.65;color:var(--muted);margin:0;">${esc(f.a)}</p></article>`
  ).join("");

  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <h1 class="ml-h1-display">Agentic Finance <span style="color:var(--accent);">(AIFI)</span></h1>
    <p id="definition" class="ml-measure" style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-4);">${esc(DEFINITION)}</p>
    <p class="ml-measure" style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0;">Agentic commerce is agents paying for goods, services, tools and data; Agentic Finance is its applied finance layer. The long form, with the stack and one purchase traced on the wire, is ${link("/blog/what-is-agentic-finance-aifi#stack", "the AIFI post")}. Every term is defined once in ${link("/glossary", "the glossary")}, and ${link("/101", "x402 and MPP 101")} starts from zero.</p>
  </div>
</header>

<section id="agent402" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">Where Agent402 sits</h2>
  <div style="border-top:1px solid var(--hairline);">${rolesHtml}</div>
</section>

<section id="faq" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">Questions</h2>
  <div style="border-top:1px solid var(--hairline);">${faqHtml}</div>
</section>

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  <div class="ml-cta-panel" style="background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-7);border-radius:var(--radius);">
    <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-5);color:var(--on-panel);">Give your agent 500+ tools</h2>
    <a class="btn btn-primary on-panel" href="/start">Add to your agent →</a>
  </div>
</section>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title, description, canonical, baseUrl, activePath: "/what-is-x402", extraCss,
    ogImage: `${baseUrl}/og/agentic-finance.png?v=${CARD_ART_VERSION}`,
    article: articleDates("/agentic-finance"),
    jsonLd: [orgLd, termLd, crumbs.ld, articleLd, faqLd],
    body,
  });
}
