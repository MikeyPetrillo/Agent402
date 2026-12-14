// /what-is-x402 — the SEO pillar page for "x402" and "MPP" (Aug 2026 revamp).
// Owns the definitional content: what x402 is, what MPP is, how they differ
// on the wire, why agents need per-call payment, why HTTP 402 sat unused for
// ~30 years, which chains settle it, who is actually using it, and a
// nine-question FAQ as full visible prose (not an accordion — crawlable,
// scannable, no interaction required to read it).
//
// Every dynamic number is a real server-side data binding, never invented:
// the rails table sums live GET /api/stats per-network settlement counts
// (joined through stats.js's CAIP2_NAMES, the same map that produces those
// counter keys — a local copy here would be a second list that could drift),
// and the adoption table is the live leaderboard snapshot's top rows.
import { siteOrgLd } from "./site-org.js";
import { GUIDE_SITE_NAME, GUIDE_EXPLAINERS, guideLink } from "./ask402-links.js";
import { ledgerShell, ledgerFooterCompact, esc, fmtNum, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { serveSellerRow } from "./listing-text.js";
import { RAILS } from "./rails.js";
import { CAIP2_NAMES } from "./stats.js";
import { powCostPhrase } from "./pow.js";

import { leaderboardCadence } from "./refresh-cadence.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { articleDates } from "./page-dates.js";
import { proseHtml } from "./prose-html.js";
const fmtUsd = (n) =>
  `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The rail count is RAILS' own length, spelled out, so the prose cannot
// outlive a rail being added or dropped.
const NUM_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen"];
const RAIL_COUNT = NUM_WORDS[RAILS.length] || String(RAILS.length);
const railList = () => {
  const usdc = RAILS.filter((r) => r.asset === "USDC").map((r) => r.name);
  const other = RAILS.filter((r) => r.asset !== "USDC").map((r) => `${r.asset} on ${r.name}`);
  return `USDC on ${usdc.slice(0, -1).join(", ")} and ${usdc.at(-1)}${other.length ? `, plus ${other.join(" and ")}` : ""}`;
};

const STEPS = [
  ["01", "The agent asks for something", "A plain HTTP request with no credentials: there is no account to authenticate against."],
  ["02", "The server answers 402 with a price", "The response names the amount, the asset, the chain, and where to pay. It is machine-readable, so the caller needs no documentation to read the terms."],
  ["03", "The agent signs a payment and retries", "It signs an EIP-3009 stablecoin transfer authorization with its own key and repeats the request with the authorization in a header. Funds are never handed to the seller's server."],
  ["04", "The server verifies, answers, then settles", `A facilitator verifies the authorization, the server runs the request, and the payment settles on chain only when the response succeeds; the receipt rides back in a PAYMENT-RESPONSE header. A failed x402 call is not charged; a payment that lands late is repaid after on-chain proof. ${SETTLE_FIRST_SENTENCE}`],
];

const COMPARE = [
  ["Full name", "x402", "MPP, the Machine Payments Protocol"],
  ["Origin", "Open standard published by Coinbase", "Tempo (paymentauth.org): the Payment HTTP authentication scheme, an IETF Internet-Draft"],
  ["Challenge", "402 with a PAYMENT-REQUIRED header (base64 JSON payment requirements)", "402 with a standard WWW-Authenticate: Payment header"],
  ["Credential", "PAYMENT-SIGNATURE header carrying the signed authorization (X-PAYMENT in x402 v1)", "Authorization: Payment, the normal HTTP auth slot"],
  ["Receipt", "PAYMENT-RESPONSE response header", "Payment-Receipt response header"],
  ["Settlement", "EIP-3009 stablecoin authorization, verified by a facilitator", "evm method: identical (EIP-3009, same facilitator); tempo method: settles natively through Tempo's own relay. Same price either way"],
  ["Client", "@x402/fetch and other x402 clients", "mppx and any HTTP client that speaks the Payment scheme"],
  ["On Agent402", "Served on every paid route", "Served on the same routes, no configuration either side"],
];

const FAQS = [
  ["What is x402?", "x402 is an open payment protocol that finally uses HTTP status code 402 Payment Required. A client asks for a resource, gets a price back, pays in a stablecoin, and the same request goes through. It lets a program buy one thing with one extra request (the quote, then the paid retry), with no subscription, no checkout page and no account."],
  ["What is MPP, the Machine Payments Protocol?", "MPP gives HTTP a native Payment authorization scheme, published as an IETF Internet-Draft. The server answers 402 with a WWW-Authenticate: Payment challenge, the client retries with Authorization: Payment credentials, and the settled response returns a Payment-Receipt header. It is a second wire for the same idea as x402: its evm method settles the same EIP-3009 USDC authorization, and its tempo method settles natively on Tempo."],
  ["What is the difference between x402 and MPP?", "They differ in wire format, not in economics. x402 carries payment requirements in a PAYMENT-REQUIRED header and the payment in a PAYMENT-SIGNATURE header; MPP uses standard HTTP authentication headers, WWW-Authenticate: Payment and Authorization: Payment, plus a Payment-Receipt on success. The price is the same either way, and Agent402 answers both on one route, so the buyer's client chooses."],
  ["What are agentic payments?", "Agentic payments are purchases made by software rather than people. An AI agent cannot sign up for twenty APIs, because it has no email, no credit card and no way to accept terms, but it can pay a fraction of a cent per call from its own wallet. The wallet is the identity, so there is nothing to register and no key to rotate."],
  ["Why was HTTP 402 unused for thirty years?", "HTTP reserved 402 Payment Required in 1997 as a placeholder for a digital cash system that never arrived. Card payments needed a redirect, a session and a human, none of which fit inside a single HTTP response. Stablecoins made a one-round-trip machine payment practical, so the status code finally has a payment system to describe."],
  ["Do I need a wallet or crypto to call an x402 API?", `Not always. Some servers, including Agent402, offer a proof-of-work tier where your own machine solves a single-use sha256 puzzle instead of paying, costing ${powCostPhrase()}. On Agent402 that covers the tools marked computePayable on <code>/api/pricing</code>; every other tool is paid per call, and quotes its price in the 402 challenge before anything is charged.`],
  ["Which blockchains settle x402 payments?", `It depends on the server. Agent402 settles x402 on ${RAIL_COUNT} chains: ${railList()}. Gas is sponsored by the facilitator on EVM chains, so callers need only the stablecoin.`],
  ["How do I sell an API over x402?", "Put an x402 paywall in front of your endpoint so unpaid requests answer 402 with your price and payment terms, then register the origin with a public index so buyers and routers can find you. See /sell for Agent402's own free, no-signup listing flow and how it prices routed calls."],
  ["Is an x402 payment refundable if the call fails?", `On a correctly implemented server the payment only completes alongside a successful response, so a failed x402 call is not charged; here a payment that lands late is repaid after on-chain proof. ${SETTLE_FIRST_SENTENCE}`],
];

const TOC = [
  ["#how", "How a paid request works"],
  ["#compare", "x402 vs MPP, side by side"],
  ["#agentic", "What agentic payments are"],
  ["#chains", "Which chains settle it"],
  ["#who", "Who is using it today"],
  ["#start", "How to start, either side"],
  ["#faq", "Questions"],
];

/** Real per-rail settlement counts, sorted by volume. Never invented: a rail
 * with no recorded settlements yet reads "·", not "0" pretending to be data
 * we actually have. */
function railsByVolume(stats) {
  const byNet = stats?.toolCallsServed?.viaUSDCByNetwork || {};
  return RAILS.map((r) => {
    const key = CAIP2_NAMES[r.caip2] || r.name.toLowerCase();
    const n = Number(byNet[key]) || 0;
    return { name: r.name, asset: r.asset, caip2: r.caip2, n, calls: n ? fmtNum(n) : "·" };
  }).sort((a, b) => b.n - a.n);
}

/** Live leaderboard top rows, excluding Agent402's own row so the adoption
 * table reads as third-party evidence rather than a self-citation: matches
 * this page's own point that a neutral index should be checkable against
 * itself. Our row is the one whose wallet is WALLET_ADDRESS (or a row marked
 * self); a row named like ours is left out too, so the table never shows our
 * name on a row we did not decide is ours. A seller is shown as the other
 * human pages show it: its own name from the envelope (escaped where it is
 * rendered), else its short wallet. */
const humanRowName = (r) => (typeof r?.sellerProvided?.name === "string" && r.sellerProvided.name ? r.sellerProvided.name : r?.name);
const humanLabel = (r) => { const n = humanRowName(r); const w = String(r?.wallet || ""); return n && n !== w ? n : (w ? `${w.slice(0, 6)}\u2026${w.slice(-4)}` : "unnamed seller"); };
function adoptionRows(leaderboardSnapshot, limit = 6) {
  const board = Array.isArray(leaderboardSnapshot?.leaderboard) ? leaderboardSnapshot.leaderboard : [];
  const self = String(process.env.WALLET_ADDRESS || "").toLowerCase();
  const ours = (r) => r?.self === true || (!!self && [r?.wallet, ...(Array.isArray(r?.wallets) ? r.wallets : [])].some((w) => String(w || "").toLowerCase() === self));
  return board
    .filter((r) => !ours(r) && !/^agent402/i.test(String(r?.name || "")))
    .slice(0, limit)
    .map(serveSellerRow)
    .map((r, i) => ({
      rank: String(i + 1).padStart(2, "0"),
      name: humanLabel(r),
      usd: fmtUsd(r.totalUsd || 0),
      calls: fmtNum(r.callsSettled),
      buyers: fmtNum(r.uniqueBuyers),
    }));
}

export function whatIsX402Page(baseUrl, { stats, leaderboardSnapshot } = {}) {
  const canonical = `${baseUrl}/what-is-x402`;
  // Titled for how the two protocols run here: the general questions ("what
  // is x402", "what is MPP") belong to the guide this page
  // links in its opening (src/ask402-links.js).
  const title = "x402 on Agent402: how an x402 paid request settles";
  const description =
    "How x402 runs on Agent402: the 402 quote, the signed payment, the receipt and the chains that settle it, with MPP compared beside it.";

  const rails = railsByVolume(stats);
  const board = adoptionRows(leaderboardSnapshot);
  const boardSellers = Number.isFinite(leaderboardSnapshot?.totalSellers) ? fmtNum(leaderboardSnapshot.totalSellers) : null;
  const windowLabel = leaderboardSnapshot?.windowLabel || "7d";

  const orgLd = siteOrgLd(baseUrl);
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["What is x402 and MPP", "/what-is-x402"]]);
  const articleLd = { "@type": "TechArticle", "@id": `${canonical}#article`, headline: title, description, inLanguage: "en", publisher: { "@id": `${baseUrl}/#organization` }, author: { "@id": `${baseUrl}/#organization` }, mainEntityOfPage: canonical, about: [{ "@type": "Thing", name: "x402" }, { "@type": "Thing", name: "Machine Payments Protocol" }, { "@type": "Thing", name: "Agentic payments" }] };
  const termsLd = { "@type": "DefinedTermSet", "@id": `${canonical}#terms`, name: "Agentic payment terms", hasDefinedTerm: [
    { "@type": "DefinedTerm", name: "x402", description: "An open payment protocol built on the HTTP 402 Payment Required status code. A client requests a resource, receives a price and payment terms, signs a stablecoin authorization, and the same request completes." },
    { "@type": "DefinedTerm", name: "MPP (Machine Payments Protocol)", description: "An HTTP authorization scheme named Payment, published as an IETF Internet-Draft. The server answers 402 with a WWW-Authenticate: Payment challenge, the client sends Authorization: Payment credentials, and the settled response carries a Payment-Receipt header." },
    { "@type": "DefinedTerm", name: "Agentic payments", description: "Machine-to-machine purchases initiated by software rather than a person, paid from the agent's own wallet without signup, card or human approval." },
    { "@type": "DefinedTerm", name: "Facilitator", description: "A service that verifies and settles an x402 or MPP payment authorization on chain, and which can sponsor gas so the payer needs only the stablecoin." },
    { "@type": "DefinedTerm", name: "Proof of work tier", description: "A payment alternative in which a caller solves a single-use, slug-scoped sha256 puzzle instead of paying, spending CPU rather than money." },
  ] };
  const faqLd = { "@type": "FAQPage", "@id": `${canonical}#faq`, mainEntity: FAQS.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) };

  const extraCss = `
.wx-scroll{overflow-x:auto}
.wx-scroll table{min-width:640px}
/* A row head is a label: it keeps one line, and the table scrolls sideways when it must. */
.wx-scroll tbody th{white-space:nowrap}
table{border-collapse:collapse;width:100%}
@media (max-width:900px){.wx-2col{grid-template-columns:minmax(0,1fr)!important}}
`;

  const tocHtml = TOC.map(([href, label]) =>
    `<a href="${href}" style="padding:var(--sp-3) var(--sp-4h);border-bottom:1px solid var(--panel-rule);text-decoration:none;color:var(--on-panel-soft);font-size:var(--fs-md);">${esc(label)}</a>`
  ).join("");

  const stepsHtml = STEPS.map(([n, t, b]) =>
    `<div style="padding:var(--sp-5) var(--sp-5);border-bottom:1px solid var(--hairline);"><div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-2);">${esc(n)}</div><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-2);color:var(--ink);">${esc(t)}</h3><p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0;">${proseHtml(b, esc)}</p></div>`
  ).join("");

  const compareRowsHtml = COMPARE.map(([label, x, m]) =>
    `<tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:700;padding:var(--sp-3h) var(--sp-4h);color:var(--ink);width:210px;">${esc(label)}</th><td style="padding:var(--sp-3h) var(--sp-4h);color:var(--muted);">${esc(x)}</td><td style="padding:var(--sp-3h) var(--sp-4h);color:var(--muted);">${esc(m)}</td></tr>`
  ).join("");

  const railsRowsHtml = rails.map((r) =>
    `<tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);color:var(--ink);">${esc(r.name)}</th><td style="padding:var(--sp-3) var(--sp-4h);font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);">${esc(r.asset)}</td><td style="padding:var(--sp-3) var(--sp-4h);font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);">${esc(r.caip2)}</td><td style="padding:var(--sp-3) var(--sp-4h);text-align:right;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);font-variant-numeric:tabular-nums;">${esc(r.calls)}</td></tr>`
  ).join("");

  const adoptionHtml = board.length
    ? board.map((r) =>
        `<tr style="border-bottom:1px solid var(--panel-rule);color:var(--on-panel);"><td style="padding:var(--sp-3) var(--sp-4h);color:var(--on-panel-faint);">${esc(r.rank)}</td><td style="padding:var(--sp-3) var(--sp-4h);">${esc(r.name)}</td><td style="padding:var(--sp-3) var(--sp-4h);text-align:right;color:var(--on-panel-soft);">${esc(r.usd)}</td><td style="padding:var(--sp-3) var(--sp-4h);text-align:right;color:var(--on-panel-muted);">${esc(r.calls)}</td><td style="padding:var(--sp-3) var(--sp-4h);text-align:right;color:var(--on-panel-muted);">${esc(r.buyers)}</td></tr>`
      ).join("")
    : `<tr><td colspan="5" style="padding:var(--sp-4h) var(--sp-4h);color:var(--on-panel-faint);">unavailable: the leaderboard snapshot has not populated yet</td></tr>`;

  const faqHtml = FAQS.map(([q, a]) =>
    `<article style="padding:var(--sp-5) 0;border-bottom:1px solid var(--hairline);"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-3);color:var(--ink);">${esc(q)}</h3><p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);margin:0;">${proseHtml(a, esc)}</p></article>`
  ).join("");

  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <div class="wx-2col" style="display:grid;grid-template-columns:1.1fr .9fr;gap:var(--sp-8);align-items:start;">
      <div>
        <h1 class="ml-h1-display">How <span style="color:var(--accent);">x402</span> settles a paid request</h1>
        <p style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-5);"><strong style="color:var(--ink);font-weight:700;">x402 is an open protocol that lets software pay for a single HTTP request in stablecoins.</strong> The server answers <span style="font-family:var(--font-mono);font-size:var(--fs-lg);">402 Payment Required</span> with a price, the client signs a payment, and the same request completes.</p>
<p style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-5);"><strong style="color:var(--ink);font-weight:700;">MPP, the Machine Payments Protocol, is a second protocol for that same handshake</strong>, carried in standard HTTP authentication headers.</p>
        <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-3);">No subscription, no checkout page, no account. Both protocols are the wire underneath <a href="/agentic-finance" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">Agentic Finance</a>, agents that pay and get paid on their own; every term is defined in the <a href="/glossary" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">glossary</a>. New to all of it? Start with the <a href="/101" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">ten-minute 101</a>.</p>
<p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0;">For an explainer on each protocol, read ${guideLink(GUIDE_EXPLAINERS.x402, "What is x402?")} and ${guideLink(GUIDE_EXPLAINERS.mpp, "What is MPP?")} on ${GUIDE_SITE_NAME}.</p>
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
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">How a paid request actually works.</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-6);">Four steps, two requests from the caller's point of view: the quote and the paid retry.</p>
  <div class="wx-2col ml-pair ml-grid ml-grid-2">
    <div style="background:var(--card);">${stepsHtml}</div>
    ${codeBlock(`<span style="color:var(--on-panel-faint);"># 1. the agent asks, without paying
</span>POST /api/hash

<span style="color:var(--on-panel-faint);"># 2. the server quotes a price (base64 JSON: scheme, network, amount, asset, payTo)
</span><span style="color:var(--accent-lit);">HTTP/1.1 402 Payment Required</span>
PAYMENT-REQUIRED: eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOi&hellip;

<span style="color:var(--on-panel-faint);"># 3. the agent signs an EIP-3009 authorization and retries
</span>POST /api/hash
PAYMENT-SIGNATURE: eyJ4NDAyVmVyc2lvbiI6MiwicGF5bG9hZCI6&hellip;

<span style="color:var(--on-panel-faint);"># 4. verified, the handler runs, then the payment settles
</span><span style="color:var(--accent-lit);">HTTP/1.1 200 OK</span>
PAYMENT-RESPONSE: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6&hellip;
<span style="color:var(--on-panel-faint);">{ "algo": "sha256", "hex": "&hellip;" }</span>`, { label: "on the wire", html: true, wrap: true, style: "margin:0;border:0" })}
  </div>
</section>

<section id="compare" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">02 / COMPARISON</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">x402 vs MPP, side by side.</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-6);">They differ in wire format, not in economics: same price, same settlement rule. Agent402 answers both on one route, so the buyer's client decides which to speak.</p>
  <div class="wx-scroll">
    <table style="font-size:var(--fs-base);border:1px solid var(--hairline);background:var(--card);">
      <thead><tr style="border-bottom:1px solid var(--hairline);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);"><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">&nbsp;</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);color:var(--accent);">x402</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);color:var(--accent);">MPP</th></tr></thead>
      <tbody>${compareRowsHtml}</tbody>
    </table>
  </div>
</section>

<section id="agentic" style="max-width:900px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">03 / AGENTIC PAYMENTS</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">What agentic payments are</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);margin:0 0 var(--sp-5);"><strong style="color:var(--ink);font-weight:700;">Agentic payments are purchases made by software rather than people.</strong> An AI agent working a task needs a live page, a filing or a conversion, and it cannot confirm an email, hold a card or accept terms of service. It can pay a fraction of a cent per call from a wallet it controls, unattended, and the payment is the identity.</p>
  <div style="border-left:2px solid var(--accent);padding:var(--sp-1) 0 var(--sp-1) var(--sp-4h);">
    <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--ink);margin:0;font-weight:500;">The practical test of an agentic payment: could the software complete the purchase with no human awake? If a human has to approve, register, or paste a key, it is not agentic.</p>
  </div>
</section>

<section id="chains" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">04 / SETTLEMENT</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">Which chains settle x402 payments?</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-6);">Each server picks the chains it accepts. Agent402 settles x402 on ${RAIL_COUNT} chains, and the facilitator sponsors gas on EVM chains, so a caller needs only the stablecoin. Counts are settled calls per rail.</p>
  <div class="wx-scroll">
    <table style="font-size:var(--fs-base);border:1px solid var(--hairline);background:var(--card);">
      <thead><tr style="border-bottom:1px solid var(--hairline);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);"><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">chain</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">asset</th><th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">caip-2</th><th scope="col" style="text-align:right;font-weight:700;padding:var(--sp-3) var(--sp-4h);">calls settled</th></tr></thead>
      <tbody>${railsRowsHtml}</tbody>
    </table>
  </div>
  <p style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);margin:var(--sp-4) 0 0;">live from <code>GET /api/stats</code> · calls served for a stablecoin payment on each x402 chain, over either wire · the split by wire, and Tempo, are on <a href="/revenue" style="color:var(--muted);">/revenue</a></p>
</section>

<section id="who" style="background:var(--panel);margin-top:var(--sp-8);border-top:1px solid var(--hairline);border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);">
    <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent-lit);margin-bottom:var(--sp-3);">05 / ADOPTION</div>
    <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--on-panel);">Who is actually settling x402 payments?</h2>
    <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--on-panel-muted);max-width:var(--measure);margin:0 0 var(--sp-6);">Sellers ranked by Base USDC settled volume, from crawling public x402 sellers and reading the chain. Agent402's own row is left out.</p>
    <div class="wx-scroll">
      <table style="font-family:var(--font-mono);font-size:var(--fs-sm);border:1.5px solid var(--panel-rule-2);background:var(--panel);">
        <thead><tr style="border-bottom:1px solid var(--panel-rule-2);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--on-panel-faint);"><th scope="col" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-4h);width:40px;">#</th><th scope="col" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-4h);">seller</th><th scope="col" style="text-align:right;font-weight:400;padding:var(--sp-3) var(--sp-4h);">usdc settled</th><th scope="col" style="text-align:right;font-weight:400;padding:var(--sp-3) var(--sp-4h);">calls</th><th scope="col" style="text-align:right;font-weight:400;padding:var(--sp-3) var(--sp-4h);">buyers</th></tr></thead>
        <tbody>${adoptionHtml}</tbody>
      </table>
    </div>
    <div style="display:flex;gap:var(--sp-4h);flex-wrap:wrap;margin-top:var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--on-panel-faint);">
      ${boardSellers ? `<span>${esc(boardSellers)} sellers scanned · ${esc(windowLabel)} window · snapshot ${esc(leaderboardCadence())}</span>` : `<span>seller count unavailable this snapshot</span>`}
      <a href="/leaderboard" class="ml-tap" style="color:var(--accent-lit);text-decoration:none;">full leaderboard →</a>
      <a href="/marketplace" class="ml-tap" style="color:var(--accent-lit);text-decoration:none;">browse every seller →</a>
    </div>
  </div>
</section>

<section id="start" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">06 / GET STARTED</div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-6);color:var(--ink);">Start on either side of the 402.</h2>
  <div class="wx-2col ml-pair ml-grid ml-grid-2">
    <div style="padding:var(--sp-5);background:var(--card);display:flex;flex-direction:column;">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-4);">SELL</div>
      <h3 style="font-weight:600;font-size:var(--fs-xl);margin:0 0 var(--sp-3);color:var(--ink);">Charge agents for your API</h3>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4h);flex:1;">Put an x402 paywall in front of your endpoint, then register the origin so buyers and routers can find you. Free to list, no signup, and nothing deducted from your price: buyers pay straight into your wallet.</p>
      ${codeBlock(`<span style="color:var(--on-panel-faint);"># we probe, you appear
</span>curl -X POST https://agent402.tools/api/index/register \
  -H 'content-type: application/json' \
  -d '{"origin":"https://seller.example"}'`, { name: "the register call", html: true, wrap: true, style: "margin:0 0 var(--sp-4h)" })}
      <a class="btn btn-secondary btn-sm" href="/sell" style="align-self:flex-start;">List your API →</a>
    </div>
    <div style="padding:var(--sp-5);background:var(--card);display:flex;flex-direction:column;">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-4);">BUY</div>
      <h3 style="font-weight:600;font-size:var(--fs-xl);margin:0 0 var(--sp-3);color:var(--ink);">Let your agent pay for tools</h3>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4h);flex:1;">Paste one MCP URL into Claude, Cursor, or any streamable-HTTP client and your agent can buy from 500+ tools. Pure-CPU tools run free over proof-of-work, so you can try it without a wallet.</p>
      ${codeBlock(`<span style="color:var(--on-panel-faint);"># zero install
</span>claude mcp add --transport http -s user \
  agent402 https://agent402.tools/mcp`, { name: "the install command", html: true, wrap: true, style: "margin:0 0 var(--sp-4h)" })}
      <a class="btn btn-secondary btn-sm" href="/start" style="align-self:flex-start;">Add to your agent →</a>
    </div>
  </div>
</section>

<section id="faq" style="max-width:900px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">07 / QUESTIONS</div>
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
    article: articleDates("/what-is-x402"),
    jsonLd: [orgLd, crumbs.ld, articleLd, termsLd, faqLd],
    extraCss,
    body,
  });
}
