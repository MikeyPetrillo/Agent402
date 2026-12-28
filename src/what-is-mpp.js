// /what-is-mpp — the Machine Payments Protocol explainer (Aug 2026 revamp,
// restyled to match /what-is-x402's visual language - same section eyebrows
// and FAQ prose). The x402 vs MPP comparison table lives on /what-is-x402
// (#compare) only; this page links it. The search target stays the
// full phrase "machine payments protocol" (the bare acronym is owned by
// Medicare and public-policy degrees), so the page leads with an extractable
// entity-first definition and stays factual about the protocol's draft
// status. /what-is-x402 remains the broader executive explainer covering
// both protocols; this page is the dedicated landing page for MPP-specific
// search intent, and the two cross-link rather than duplicate scope.
import { ownHost } from "./own-copy.js";
import { isHostedService } from "./operator-identity.js";
import { siteOrgLd } from "./site-org.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { GUIDE_SITE_NAME, GUIDE_EXPLAINERS, guideLink, guideText } from "./ask402-links.js";
import { ledgerShell, ledgerFooterCompact, codeBlock, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";

import { mppFlagshipRows, mppFlagshipSnippet, mppFlagshipOffersPhrase, MPP_FLAGSHIP_SNIPPET_SLUG } from "./mpp-flagship.js";
import { mppOfferGateSentenceIfOffered, visaCliMppSentence } from "./mpp-offers.js";
import { articleDates } from "./page-dates.js";
const STEPS = [
  ["01", "The client requests a paid resource", "A plain HTTP request, no credentials attached. The server answers 402 Payment Required with a WWW-Authenticate: Payment challenge naming the price, the asset, the chain, and a one-time challenge id."],
  ["02", "The client signs and retries", "It signs a payment authorization for exactly that amount with its own wallet key and repeats the identical request, carrying the signed credential in an Authorization: Payment header. The key never leaves the client."],
  ["03", "The server verifies, runs, then settles", `The credential is checked against the challenge, the request runs, and the payment settles only when the response succeeds, so on the evm method a failed call is not charged. ${SETTLE_FIRST_SENTENCE} The exception is a Tempo credential the client broadcast itself (push mode): that transfer is already on chain before the request runs.`],
  ["04", "The response carries a receipt", "A Payment-Receipt header naming the settlement returns with the result."],
];

const FAQS = [
  { q: "What is the Machine Payments Protocol (MPP)?", a: "MPP is an open protocol, published as an IETF Internet-Draft, that lets software pay for web services per request using HTTP's standard authentication mechanism. A paid endpoint answers an unpaid request with status 402 and a WWW-Authenticate: Payment challenge naming a price; the client answers with a signed stablecoin payment in an Authorization: Payment header; the server verifies it, runs the request, settles the payment on-chain, and returns the result with a Payment-Receipt header naming the settlement." },
  { q: "How is MPP different from x402?", a: "They are two dialects of the same idea: pay-per-request over HTTP 402, settled in stablecoins. x402 (from Coinbase) carries payment terms in a PAYMENT-REQUIRED header and the payment in a PAYMENT-SIGNATURE header; MPP carries the same handshake through the web's standard auth headers (WWW-Authenticate / Authorization, defined in RFC 9110). A server can speak both from the same URL at the same price." },
  { q: "Is MPP a finished standard?", a: "It is published as an IETF Internet-Draft and in active development: the Payment HTTP authentication scheme is documented at paymentauth.org with the reference implementation in the tempoxyz/mpp repository. Live services accept MPP payments on mainnet today; as with any draft-stage protocol, details can still evolve." },
  // gated: the answer says what every 402 carries, so the offer gate's
  // sentence (src/mpp-offer-gate.js) is added to it at render time.
  { gated: true, q: "Where can I see MPP working right now?", a: `Every endpoint a wallet pays on Agent402.Tools is dual-stack: the same 402 response carries both an x402 offer and a WWW-Authenticate: Payment challenge, a stock mppx client works unmodified (the routes that know you by the wallet that pays, such as memory, and the long-running report routes take its evm method only), and settled responses return a Payment-Receipt naming the settlement transaction.${isHostedService() ? " A real purchase settles over the native MPP wire daily as part of the service's paid canary." : ""}` },
  { q: "How do I accept MPP payments on my own API?", a: "If you already speak x402, a translation layer can add MPP without touching settlement: answer 402s with an additional WWW-Authenticate: Payment challenge derived from your existing offer, and re-encode inbound Authorization: Payment credentials into your existing verification path. Agent402's implementation of exactly that pattern is open source (AGPL) in its server repository, and the mppx tooling in tempoxyz/mpp provides the client and codec primitives." },
];

const TOC = [
  ["#how", "How one payment works"],
  ["#live", "Where it settles today"],
  ["#start-here", "Start here: routes to try first"],
  ["#start", "Accept it on your own API"],
  ["#faq", "Questions"],
];

// "Start here" block: the MPP start-here set from src/mpp-flagship.js, with
// method, path and price read from the catalog passed in (never typed). No
// catalog, no block.
function startHereSection(baseUrl, catalog) {
  const rows = catalog ? mppFlagshipRows(catalog) : [];
  if (!rows.length) return "";
  const snipRow = rows.find((r) => r.slug === MPP_FLAGSHIP_SNIPPET_SLUG) || rows[0];
  const snipQuery = snipRow.slug === "crypto-price" ? "?coins=BTC,ETH&currency=usd" : "";
  const rowHtml = rows.map((r) =>
    `<tr style="border-bottom:1px solid var(--hairline);"><td style="padding:var(--sp-3) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-sm);white-space:nowrap;"><a href="/tools/${esc(r.slug)}" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">${esc(r.method)} ${esc(r.path)}</a></td><td style="padding:var(--sp-3) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);white-space:nowrap;" data-mpp-price="${esc(r.slug)}">${esc(r.price)}</td><td style="padding:var(--sp-3) var(--sp-4);color:var(--muted);">${esc(r.why)}</td></tr>`
  ).join("");
  return `
<section id="start-here" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">03 / START HERE</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">New to MPP? Try these routes first.</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);">${rows.length} fast, low-priced routes. Every one answers in one call, returns JSON, and the routes ${esc(mppFlagshipOffersPhrase())}. The same list is in <a href="/llms.txt" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">/llms.txt</a> and marked <span style="font-family:var(--font-mono);font-size:var(--fs-base);color:var(--ink);">x-mpp-flagship</span> in <a href="/openapi.json" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">/openapi.json</a>.</p>
  <div class="wm-scroll">
    <table style="font-size:var(--fs-base);border:1px solid var(--hairline);background:var(--card);">
      <thead><tr style="border-bottom:1px solid var(--hairline);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);"><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4);">Route</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4);">Price</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4);">What it returns</th></tr></thead>
      <tbody>${rowHtml}</tbody>
    </table>
  </div>
  ${codeBlock(mppFlagshipSnippet(snipRow, baseUrl, snipQuery), { label: `pay ${snipRow.method} ${snipRow.path} with mppx`, wrap: true, style: "margin:var(--sp-5) 0 0" })}
</section>`;
}

export function whatIsMppPage(baseUrl, catalog = null) {
  const startHere = startHereSection(baseUrl, catalog);
  const canonical = `${baseUrl}/what-is-mpp`;
  // Which clients get the x402 offer alone; "" when the gate is off or no MPP
  // challenge is sent.
  const offerGate = mppOfferGateSentenceIfOffered({ code: (x) => x });
  const visaCli = visaCliMppSentence();
  const faqs = FAQS.map((f) => (f.gated && offerGate ? { ...f, a: `${f.a} ${offerGate}` } : f));
  // Titled for how MPP runs here: the general question ("what is MPP")
  // belongs to the guide this page links in its opening
  // (src/ask402-links.js).
  const title = "MPP on Agent402: how a Machine Payments Protocol payment works";
  const description =
    "How MPP, the Machine Payments Protocol, runs on Agent402: the Payment challenge, the credential, the Payment-Receipt and how it compares to x402.";

  const orgLd = siteOrgLd(baseUrl);
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["What is MPP", "/what-is-mpp"]]);
  const articleLd = { "@type": "Article", "@id": `${canonical}#article`, headline: title, description, publisher: { "@id": `${baseUrl}/#organization` }, author: { "@id": `${baseUrl}/#organization` }, mainEntityOfPage: canonical };
  const faqLd = { "@type": "FAQPage", "@id": `${canonical}#faq`, mainEntity: faqs.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };

  const extraCss = `
.wm-scroll{overflow-x:auto}
.wm-scroll table{min-width:640px}
table{border-collapse:collapse;width:100%}
@media (max-width:900px){.wm-2col{grid-template-columns:minmax(0,1fr)!important}}
`;

  const tocHtml = TOC.filter(([href]) => href !== "#start-here" || startHere).map(([href, label]) =>
    `<a href="${href}" style="padding:var(--sp-3) var(--sp-4h);border-bottom:1px solid var(--panel-rule);text-decoration:none;color:var(--on-panel-soft);font-size:var(--fs-md);">${esc(label)}</a>`
  ).join("");

  const stepsHtml = STEPS.map(([n, t, b]) =>
    `<div style="padding:var(--sp-5) var(--sp-5);border-bottom:1px solid var(--hairline);"><div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-2);">${esc(n)}</div><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-2);color:var(--ink);">${esc(t)}</h3><p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0;">${esc(b)}</p></div>`
  ).join("");

  const faqHtml = faqs.map((f) =>
    `<article style="padding:var(--sp-5) 0;border-bottom:1px solid var(--hairline);"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-3);color:var(--ink);">${esc(f.q)}</h3><p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);margin:0;">${esc(f.a)}</p></article>`
  ).join("");

  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <div class="wm-2col" style="display:grid;grid-template-columns:1.1fr .9fr;gap:var(--sp-8);align-items:start;">
      <div>
        <h1 class="ml-h1-display">What is <span style="color:var(--accent);">MPP</span>?</h1>
        <p style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-4);"><strong style="color:var(--ink);font-weight:700;">MPP, the Machine Payments Protocol, is an open protocol</strong> (an IETF Internet-Draft) that lets software pay for web services per request through HTTP's own authentication headers.</p>
        <p style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-4);">A paid endpoint answers <code>402 Payment Required</code> with a <code>WWW-Authenticate: Payment</code> challenge. The client answers with a signed stablecoin payment, and the server verifies it, settles on chain and returns the result with a <code>Payment-Receipt</code>.</p>
        <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0;">No accounts, no API keys, no subscriptions. MPP and <a href="/what-is-x402" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">x402</a> are the two wires under <a href="/agentic-finance" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">Agentic Finance</a>; terms are in the <a href="/glossary" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">glossary</a>.${guideText(` For an explainer on MPP, read ${guideLink(GUIDE_EXPLAINERS.mpp, "What is MPP?")} on ${GUIDE_SITE_NAME}.`)}</p>
      </div>
      <div style="border:1px solid var(--hairline);background:var(--panel);border-radius:var(--radius);">
        <div style="padding:var(--sp-3) var(--sp-4h);border-bottom:1px solid var(--panel-rule-2);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.08em;color:var(--on-panel-dim);">ON THIS PAGE</div>
        <div style="display:flex;flex-direction:column;">${tocHtml}</div>
      </div>
    </div>
  </div>
</header>

<section id="how" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">01 / THE HANDSHAKE</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">How one MPP payment works.</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-6);">Two HTTP round trips, on the standard <span style="font-family:var(--font-mono);font-size:var(--fs-base);color:var(--ink);">WWW-Authenticate</span> / <span style="font-family:var(--font-mono);font-size:var(--fs-base);color:var(--ink);">Authorization</span> headers of RFC 9110.</p>
  <div class="wm-2col ml-pair ml-grid ml-grid-2">
    <div style="background:var(--card);">${stepsHtml}</div>
    ${codeBlock(`<span style="color:var(--on-panel-faint);"># 1. the client asks, without paying
</span>POST /api/hash

<span style="color:var(--on-panel-faint);"># 2. the server quotes a price (one challenge per method and chain)
</span><span style="color:var(--accent-lit);">HTTP/1.1 402 Payment Required</span>
WWW-Authenticate: Payment id="8w5V62E3&hellip;", realm="${ownHost()}",
  method="evm", intent="charge", request="eyJhbW91bnQiOiIxMDAwIi&hellip;",
  expires="&hellip;", opaque="eyJ4NDAyIjoi&hellip;"

<span style="color:var(--on-panel-faint);"># 3. the client signs and retries
</span>POST /api/hash
Authorization: Payment eyJjaGFsbGVuZ2UiOn&hellip;

<span style="color:var(--on-panel-faint);"># 4. verified, the handler runs, then the payment settles
</span><span style="color:var(--accent-lit);">HTTP/1.1 200 OK</span>
Payment-Receipt: eyJtZXRob2QiOiJldm0i&hellip;
<span style="color:var(--on-panel-faint);">{ "algo": "sha256", "hex": "&hellip;" }</span>`, { label: "on the wire", html: true, wrap: true, style: "margin:0;border:0" })}
  </div>
  <p id="compare" class="ml-measure" style="font-size:var(--fs-base);line-height:1.65;color:var(--muted);margin:var(--sp-5) 0 0;">Header by header against x402, with each method's settlement: <a href="/what-is-x402#compare" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">the comparison table</a>. <a href="/glossary#facilitator" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">Facilitator</a> and <a href="/glossary#settlement" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">settlement</a> are defined in the glossary.</p>
</section>

<section id="live" style="background:var(--panel);margin-top:var(--sp-8);border-top:1px solid var(--hairline);border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);">
    <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent-lit);margin-bottom:var(--sp-3);">02 / IS IT REAL?</div>
    <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--on-panel);">Where MPP settles today.</h2>
    <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--on-panel-muted);max-width:var(--measure);margin:0 0 var(--sp-4h);">Every endpoint a wallet pays on <a href="/" style="color:var(--accent-lit);">Agent402.Tools</a> is dual-stack: the same 402 carries an x402 offer <em>and</em> an MPP challenge, and a stock <span style="font-family:var(--font-mono);font-size:var(--fs-base);color:var(--on-panel);">mppx</span> client works unmodified.${offerGate ? ` ${esc(offerGate)}` : ""}${visaCli ? ` ${esc(visaCli)}` : ""}${isHostedService() ? " A real purchase settles over the native MPP wire every day in the service's paid canary." : ""}</p>
    <p style="font-size:var(--fs-base);line-height:1.6;color:var(--on-panel-faint);margin:0;">Reference tooling: <a href="https://github.com/tempoxyz/mpp" rel="noopener" style="color:var(--accent-lit);">tempoxyz/mpp</a> on GitHub. Spec: the Payment auth scheme at <a href="https://paymentauth.org" rel="noopener" style="color:var(--accent-lit);">paymentauth.org</a>.</p>
  </div>
</section>

${startHere}
<section id="start" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">${startHere ? "04" : "03"} / ACCEPT IT</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">How do I accept MPP payments on my own API?</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-6);">If you already speak x402, add MPP as a translation layer in front of your existing verification path; the steps are in the last question below.</p>
  <div class="wm-2col ml-pair ml-grid ml-grid-2">
    <div style="padding:var(--sp-5);background:var(--card);display:flex;flex-direction:column;">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-4);">SELL</div>
      <h3 style="font-weight:600;font-size:var(--fs-xl);margin:0 0 var(--sp-3);color:var(--ink);">List your API, both wires included</h3>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4h);flex:1;">Serve x402 and register your origin to be listed. To answer MPP on your own endpoint too, put the tollbooth in front of it: it speaks both. No signup, nothing deducted from your price.</p>
      <a class="btn btn-secondary btn-sm" href="/sell" style="align-self:flex-start;">List your API →</a>
    </div>
    <div style="padding:var(--sp-5);background:var(--card);display:flex;flex-direction:column;">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-4);">BUY</div>
      <h3 style="font-weight:600;font-size:var(--fs-xl);margin:0 0 var(--sp-3);color:var(--ink);">Pay in either dialect</h3>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4h);flex:1;">An mppx client and an @x402/fetch client both work unmodified against every paid route on Agent402: the buyer's client picks.</p>
      <a class="btn btn-secondary btn-sm" href="/start" style="align-self:flex-start;">Add to your agent →</a>
    </div>
  </div>
</section>

<section id="faq" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">${startHere ? "05" : "04"} / QUESTIONS</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-6);color:var(--ink);">Questions people and agents ask.</h2>
  <div style="display:flex;flex-direction:column;gap:0;border-top:1px solid var(--hairline);">${faqHtml}</div>
</section>

${ledgerFooterCompact()}`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    activePath: "/what-is-x402",
    extraCss,
    article: articleDates("/what-is-mpp"),
    jsonLd: [orgLd, crumbs.ld, articleLd, faqLd],
    body,
  });
}
