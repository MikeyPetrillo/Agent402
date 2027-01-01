// /101 - "x402 & MPP 101": a presenter-mode walkthrough for people who know
// nothing about this space, built to be TALKED THROUGH with a prospect on a
// call or a screen share (the operator, 2026-08-18: "I need an x402 101 section so I
// can walk it through potential customers"). Clear wording, one idea per
// slide, an analogy that holds from start to finish (a vending machine: the
// price is on the glass, you put a coin in, you get the item and a receipt,
// no membership), speaker notes for the presenter (N key), and one LIVE
// demo slide that makes the real request against this server so the
// audience watches a 402 turn into a 200 in front of them:
//   1. ask without paying  -> the real 402, decoded into English (both wires)
//   2. pay with a puzzle   -> proof-of-work in the browser, the tool answers
//   3. the paid rail        -> the newest real settlement on each chain, from
//                              /api/revenue, with its explorer link
// Real numbers doctrine: nothing on the demo slide is mocked - the 402, the
// puzzle, the result and the receipts are fetched from this server at click
// or load time. Counts in copy stay evergreen ("500+"). No em dashes.
// Behaviour lives in assets/js/x402-101.js (CSP: no inline scripts).
import { ownHost } from "./own-copy.js";
import { siteOrgLd } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";
import { routingProofSentence } from "./routing-proof.js";
import { powCostPhrase } from "./pow.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { resolveRailCountTokens } from "./rails.js";
import { paidCallFigure, paidCallScript, PAID_CALL_CSS } from "./paid-call-figure.js";
import { priceWords } from "./pages.js";

// [id, kicker, headline, bodyHtml (trusted, authored here), notesText, opts]
// notesText is the presenter's talk track - shown only with the N key / print.
// The closing slide's card for a reader with no wallet, shown while credits are on sale.
const NEXT_SELL_CARD = `<div class="ml-card"><strong>Sell into it</strong>`;
const NEXT_CARD_CARD = `<div class="ml-card"><strong>Pay by card</strong><p>No wallet: prepaid credits bought by card pay for most paid tools.</p><a href="/credits">/credits &rarr;</a></div>`;

export const SLIDES = [
  {
    id: "cover", kicker: "x402 and MPP 101",
    headline: "How software pays for things.",
    body: `<p class="s101-lead">The two open protocols that let an AI agent pay for what it uses, per request, with no account. Slide 03 makes a real payment request on this server.</p>
<p class="s101-hint"><kbd>&rarr;</kbd> <kbd>&larr;</kbd> move, <kbd>N</kbd> notes, <kbd>P</kbd> print</p>`,
    notes: "One problem, one old idea, one live demo, then what it means for them. If they know nothing about crypto payments, that is the right starting point: this is about HTTP.",
  },
  {
    id: "problem", kicker: "01 / the problem",
    headline: "An AI agent cannot sign up for anything.",
    body: `<p>An agent doing a real job needs things it does not have: a live web page, a filing, a conversion, a piece of data. Each sits behind a signup, an API key, a credit card, or a terms-of-service checkbox.</p>
<p>A program has no inbox to confirm, no card, no authority to accept terms, and no way to keep twenty keys safe.</p>
<div class="s101-analogy"><span>Analogy</span> Imagine sending a robot to buy a coffee, and every cafe in town requires a membership card, a phone number and a monthly plan before it will sell one cup.</div>`,
    notes: "The key sentence: 'the useful internet is behind signups, and a program cannot sign up.' Ask: how would an agent get one of your API keys today? Usually a human does it by hand.",
  },
  {
    id: "402", kicker: "02 / the old idea",
    headline: "The web already had a button for this: <span class=\"s101-accent\">402 Payment Required</span>.",
    body: `<p>In 1997 the web's authors reserved a response code for "this costs money" and never used it, because a card payment could not fit inside one web request. With stablecoins, a payment is a small signed message that travels inside the request.</p>
<div class="s101-analogy"><span>Analogy</span> A vending machine. The price is printed on the glass (the 402). You put a coin in (the payment rides on the retry). You get the item (the answer) and a receipt.</div>
<p>Two open protocols do exactly this: <strong>x402</strong> (started by Coinbase) and <strong>MPP</strong>, the Machine Payments Protocol (started by Tempo, on a standards track).</p>`,
    notes: "Do not go deep on blockchains here: a payment can be a signed note inside an HTTP request. If asked 'why now': stablecoins made a dollar payment small and cheap enough to ride in a header.",
  },
  {
    id: "demo", kicker: "03 / watch it happen", live: true,
    headline: "A real request, right now.",
    body: `<div class="s101-demo" id="s101-demo">
  <div class="s101-step" data-step="1">
    <div class="s101-step-h"><span class="s101-num">1</span><strong>Ask without paying.</strong> <span class="s101-muted">The agent calls a tool on this server with no payment attached.</span></div>
    <button class="btn btn-secondary s101-btn" id="s101-ask" type="button">GET ${ownHost()}/api/uuid &rarr;</button>
    <div class="s101-out" id="s101-ask-out" aria-live="polite"></div>
  </div>
  <div class="s101-step" data-step="2">
    <div class="s101-step-h"><span class="s101-num">2</span><strong>Pay.</strong> <span class="s101-muted">Money from a wallet, or, on the free tier, a puzzle (${esc(powCostPhrase())}). This browser has no wallet, so it solves the puzzle.</span></div>
    <button class="btn btn-secondary s101-btn" id="s101-pay" type="button" disabled>Solve the puzzle and retry &rarr;</button>
    <div class="s101-out" id="s101-pay-out" aria-live="polite"></div>
  </div>
  <div class="s101-step" data-step="3">
    <div class="s101-step-h"><span class="s101-num">3</span><strong>The paid rail, for real.</strong> <span class="s101-muted">A money payment settles on a public ledger. The newest payments to this server, read live from the chain:</span></div>
    <div class="s101-out" id="s101-receipts" aria-live="polite"><span class="s101-muted">loading the latest settlements&hellip;</span></div>
  </div>
</div>`,
    notes: "Click step 1. Read the decoded 402 out loud: 'the server says: this costs a tenth of a cent, pay in USDC, on any of these chains, to this address, valid for five minutes.' Point out the two headers: same offer, two dialects (x402 and MPP). Click step 2: 'this browser has no wallet, so it pays with a fraction of a second of work instead of money.' The tool answers. Then step 3: a real payment on a public ledger; click it.",
  },
  {
    id: "recap", kicker: "04 / what just happened",
    headline: "Ask. Pay. Get. Three steps, a couple of seconds.",
    body: `<ol class="s101-steps">
<li><strong>Ask.</strong> The agent makes an ordinary web request. The server answers 402 and, in the headers, quotes a price: which currency, which chain, which address, how much, valid until when.</li>
<li><strong>Pay.</strong> The agent's wallet signs a permission slip for exactly that amount ("move $0.001 from me to them, valid for five minutes") and repeats the same request with the slip attached. The key never leaves the agent, and it pays no network fee.</li>
<li><strong>Get.</strong> The server checks the slip, does the work, moves the money on chain, and returns the answer with a receipt that ties this payment to this response.</li>
</ol>
<div class="s101-analogy"><span>Why it works for machines</span> There is nothing to sign up for, so there is nothing to leak. Payment is the identity, and every call has its own receipt.</div>`,
    notes: "Slow down here. The permission slip is the concept people miss: the agent signs an authorization and the seller's settlement service moves the funds. That is why the buyer pays no gas and the key stays private.",
  },
  {
    id: "wires", kicker: "05 / two dialects, one price",
    headline: "x402 and MPP: same handshake, different headers.",
    body: `<div class="s101-table"><table>
<thead><tr><th></th><th>x402</th><th>MPP</th></tr></thead>
<tbody>
<tr><th>Started by</th><td>Coinbase (x402.org)</td><td>Tempo, with Stripe; the Payment auth scheme at paymentauth.org, published as an IETF Internet-Draft</td></tr>
<tr><th>The price rides in</th><td><code>PAYMENT-REQUIRED</code> header</td><td><code>WWW-Authenticate: Payment</code> (the web's normal login mechanism)</td></tr>
<tr><th>The payment rides in</th><td><code>PAYMENT-SIGNATURE</code> header</td><td><code>Authorization: Payment</code> header</td></tr>
<tr><th>The receipt</th><td><code>PAYMENT-RESPONSE</code></td><td>signed <code>Payment-Receipt</code></td></tr>
<tr><th>Settles</th><td>USDC via a facilitator (Base, Solana, Polygon and {{railsMoreThan3}} more)</td><td>the same way on Base/Celo, or natively on Tempo</td></tr>
</tbody></table></div>
<p>Agent402 answers <strong>both</strong> on the same 402 at the same price. The buyer's software picks the dialect.</p>`,
    notes: "Non-technical audience: 'two dialects of the same idea, and we speak both.' Technical: MPP reuses the web's standard auth headers; neither protocol requires the other.",
  },
  {
    id: "money", kicker: "06 / the money",
    headline: "Dollars on a public ledger, and receipts anyone can check.",
    body: `<p><strong>Stablecoins</strong> are dollars on a public ledger: USDC is designed to hold one dollar. Payments here are USDC (or USDG on Robinhood Chain), never a volatile token.</p>
<p><strong>{{RailCount}} chains.</strong> A buyer pays on whichever chain their wallet already uses; the 402 lists every rail with its own amount, the list price on most and a little more on a rail whose settlement carries a fee. On the EVM chains the buyer pays no network fee at all.</p>
<p><strong>Every payment is a public record.</strong> Sellers can be ranked by settlements the chain shows, revenue can be published with proof, and a router can try sellers with proven settlement before anyone untested.</p>
<p class="s101-links"><a href="/revenue">Live transactions, with each chain linked to its public record &rarr;</a></p>`,
    notes: "'Is this crypto speculation?' No: dollar stablecoins only, and the buyer needs no native token on the EVM chains. The public ledger enables trust without accounts; on /revenue every chain links to its public record.",
  },
  {
    id: "agent402", kicker: "07 / where we sit",
    headline: "Agent402 ships the market that runs on the protocol.",
    body: `<div class="s101-grid ml-grid ml-grid-2">
<div class="ml-card"><div class="s101-tag">Buy</div><strong>500+ pay-per-call tools</strong><p>Web search with citations, headless browser, PDFs, OCR, financial and SEC data, an OpenAI-compatible LLM gateway. Every one priced per call and settled on chain over x402 or MPP; the model-backed ones are marked as such.</p></div>
<div class="ml-card"><div class="s101-tag">Route</div><strong>An open index and a Smart Order Router</strong><p>One call resolves a task to the best seller across the whole ecosystem, ours or anyone's, buys the result from that seller and sells it to the agent. ${routingProofSentence()}</p></div>
<div class="ml-card"><div class="s101-tag">Sell</div><strong>The tollbooth</strong><p>One line in front of any site or API: humans browse free, agents pay per request over both wires, straight to your wallet. Non-custodial, and nothing is deducted from your price.</p></div>
<div class="ml-card"><div class="s101-tag">Prove</div><strong>Numbers you can check</strong><p>Live transaction counts by rail and wire (external revenue underneath), an on-chain seller leaderboard, uptime measured from outside, refunds ledgered.</p></div>
</div>`,
    notes: "A data or API company: lead with Sell (the tollbooth puts a price on their existing API). An agent builder: lead with Buy and Route (one integration, 500+ tools, and a router across the whole ecosystem).",
  },
  {
    id: "meaning", kicker: "08 / why it matters",
    headline: "Agentic finance: agents that pay and get paid on their own.",
    body: `<p>A market forms on top of the plumbing: price discovery, routing between competing sellers, reliability signals, receipts, transparent revenue. Software agents become customers and vendors.</p>
<p>The practical test for any of it: <em>could the software complete the purchase with no human awake?</em> If a human has to approve, register or paste a key, it is not agentic.</p>
<p class="s101-links"><a href="/agentic-finance">The definition and the stack &rarr;</a> <a href="/glossary">Every term, defined once &rarr;</a></p>`,
    notes: "Keep the brand first: 'Agent402 is the applied layer of agentic finance.' Send the glossary after the call.",
  },
  {
    id: "next", kicker: "09 / try it",
    headline: "Try it yourself.",
    body: `<div class="s101-grid ml-grid">
<div class="ml-card"><strong>Play with the tools</strong><p>Try any free-tier tool in the browser, no wallet.</p><a href="/playground">/playground &rarr;</a></div>
<div class="ml-card"><strong>Add it to an agent</strong><p>Claude, Grok Build, or any MCP client in one line; SDKs for OpenAI, LangChain, Vercel AI and more.</p><a href="/docs#add">/docs &rarr;</a></div>
<div class="ml-card"><strong>Sell into it</strong><p>Put a price on your API or site with the tollbooth, and register on the index.</p><a href="/sell">/sell &rarr;</a></div>
</div>
<p class="s101-hint">Questions to leave them with: which of your endpoints would an agent pay for today? And what would your agent buy if it could?</p>`,
    notes: `Close with a next step for their role, and offer to run the live demo against THEIR endpoint next time. Send this deck's URL after the call: ${ownHost()}/101; P prints it as one page.`,
  },
];

const CSS = `
html{scroll-behavior:smooth}
.s101-wrap{scroll-snap-type:y proximity}
.s101-slide{min-height:calc(100vh - 64px);scroll-snap-align:start;border-bottom:1px solid var(--hairline);display:flex;align-items:center}
.s101-in{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);width:100%}
@media(max-width:600px){.s101-in{padding-left:var(--gutter);padding-right:var(--gutter)}.s101-in .s101-h2{font-size:var(--fs-2xl)}.s101-in .s101-analogy{text-wrap:balance}}
.s101-kicker{font-family:var(--font-mono);font-size:var(--fs-sm);letter-spacing:.14em;text-transform:uppercase;color:var(--accent);margin-bottom:var(--sp-4)}
.s101-h{color:var(--ink)}
/* A slide's headline (every slide after the first; the first is the page's h1, .ml-h1). */
.s101-h2{font-weight:700;font-size:clamp(var(--fs-3xl),5vw,var(--fs-5xl));line-height:1.02;letter-spacing:-.03em;margin:0 0 var(--sp-5);text-wrap:balance}
.s101-accent{color:var(--accent)}
.s101-slide p{font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4);max-width:var(--measure)}
.s101-lead{font-size:var(--fs-xl)!important;color:var(--ink)!important}
.s101-hint{font-size:var(--fs-sm)!important;color:var(--muted)!important}
.s101-hint kbd{border:1px solid var(--hairline);padding:var(--sp-0h) var(--sp-1);font-family:var(--font-mono)}
.s101-analogy{border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-3) var(--sp-4h);margin:var(--sp-5) 0;font-size:var(--fs-lg);line-height:1.55;color:var(--ink);max-width:var(--measure)}
.s101-analogy span{display:block;font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--accent);margin-bottom:var(--sp-1)}
.s101-steps{padding-left:var(--sp-5);max-width:var(--measure)}
.s101-steps li{font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin-bottom:var(--sp-3)}
.s101-steps li strong{color:var(--ink)}
.s101-fig{max-width:820px;margin:var(--sp-2) 0 var(--sp-4h)}
.s101-table{overflow-x:auto;margin:0 0 var(--sp-4h)}
.s101-table table{border-collapse:collapse;width:100%;min-width:640px;font-size:var(--fs-base);border:1px solid var(--hairline);background:var(--card)}
.s101-table th,.s101-table td{text-align:left;padding:var(--sp-3) var(--sp-3h);border-bottom:1px solid var(--hairline);vertical-align:top;color:var(--muted)}
.s101-table thead th{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--accent);border-bottom:1px solid var(--hairline)}
.s101-table tbody th{color:var(--ink);font-weight:700;width:180px;white-space:nowrap}
.s101-table code{font-family:var(--font-mono);font-size:var(--fs-md);color:var(--ink)}
.s101-grid{margin-bottom:var(--sp-4h)}
.s101-grid>div strong{display:block;font-size:var(--fs-lg);color:var(--ink)}
.s101-grid>div p{font-size:var(--fs-base)!important}
.s101-grid>div a{margin-top:auto;align-self:flex-start;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent)}
.s101-tag{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;color:var(--accent);margin-bottom:var(--sp-2)}
.s101-links{display:flex;flex-wrap:wrap;gap:var(--sp-2) var(--sp-4h)}
.s101-links a{font-family:var(--font-mono);font-size:var(--fs-md);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent)}
.s101-demo{border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);}
.s101-step{padding:var(--sp-4h) var(--sp-5);border-bottom:1px solid var(--hairline)}
.s101-step-h{font-size:var(--fs-lg);line-height:1.5;color:var(--ink);margin-bottom:var(--sp-2)}
.s101-num{display:inline-block;width:24px;height:24px;border:1px solid var(--hairline);text-align:center;font-family:var(--font-mono);font-size:var(--fs-xs);line-height:22px;margin-right:var(--sp-2)}
.s101-muted{color:var(--muted);font-weight:400}
.s101-out{font-family:var(--font-mono);font-size:var(--fs-sm);line-height:1.7;margin-top:var(--sp-3);white-space:pre-wrap;word-break:break-word;color:var(--ink)}
.s101-out .ok{color:var(--ok);font-weight:700}
.s101-out .k{color:var(--muted)}
.s101-out details{margin-top:var(--sp-1)}
.s101-out summary{cursor:pointer;color:var(--faint);font-size:var(--fs-xs)}
.s101-out pre{background:var(--panel);color:var(--on-panel);padding:var(--sp-2) var(--sp-3);font-size:var(--fs-xs);overflow-x:auto;margin:var(--sp-1) 0 0}
.s101-out a{color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent)}
.s101-notes{display:none;margin-top:var(--sp-5);border:1.5px dashed var(--accent);padding:var(--sp-3h) var(--sp-4h);font-size:var(--fs-base);line-height:1.55;color:var(--ink);background:var(--paper);max-width:var(--measure)}
.s101-notes span{display:block;font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--accent);margin-bottom:var(--sp-1)}
body.s101-show-notes .s101-notes{display:block}
.s101-bar{position:sticky;bottom:0;z-index:5;background:var(--panel);color:var(--on-panel);font-family:var(--font-mono);font-size:var(--fs-xs);padding:var(--sp-2) var(--sp-4);display:flex;justify-content:space-between;gap:var(--sp-3);align-items:center;flex-wrap:wrap}
.s101-bar .s101-progress{color:var(--on-panel-dim)}
.s101-bar>span:first-child{display:flex;flex:none;gap:var(--sp-1)}
.s101-bar button{white-space:nowrap}
@media (max-width:900px){.s101-slide{min-height:auto}}
@media print{.s101-slide{min-height:auto;page-break-inside:avoid;border-bottom:1px solid var(--dash)}.s101-notes{display:block!important}.s101-bar,.s101-btn{display:none!important}}
`;

export function x402101Page(baseUrl, { demoTool = null } = {}) {
  // The recap slide shows the demo's own call (the catalog's uuid tool) step
  // by step, at its catalog price; with no such tool the figure is left out.
  const recapFigure = demoTool ? `<div class="s101-fig">${paidCallFigure({ method: String(demoTool.route).split(" ")[0], path: String(demoTool.route).split(" ")[1], price: priceWords(demoTool).short })}</div>` : "";
  const canonical = `${baseUrl}/101`;
  const title = "x402 and MPP 101: how software pays for things, in ten minutes";
  const description = "A walkthrough of how an AI agent pays over x402 and MPP: the 402 quote, the payment and the receipt, with a live demo against a real server.";
  const slides = SLIDES.map((s, i) => `
<section class="s101-slide" id="${esc(s.id)}" data-index="${i}">
  <div class="s101-in ml-col">
    <div class="s101-kicker">${esc(s.kicker)}</div>
    ${i === 0 ? `<h1 class="ml-h1 s101-h">${s.headline}</h1>` : `<h2 class="s101-h s101-h2">${s.headline}</h2>`}
    ${resolveRailCountTokens(s.id === "next" && creditsSalesEnabled() ? s.body.replace(NEXT_SELL_CARD, `${NEXT_CARD_CARD}\n${NEXT_SELL_CARD}`) : s.body)}${s.id === "recap" ? recapFigure : ""}
    <aside class="s101-notes"><span>Speaker notes</span>${esc(s.notes)}</aside>
  </div>
</section>`).join("");
  const howToLd = {
    "@type": "HowTo", "@id": `${canonical}#howto`, name: "How an AI agent pays for a request over x402 or MPP",
    description,
    step: [
      { "@type": "HowToStep", name: "Ask", text: "The agent makes an ordinary HTTP request. The server answers 402 Payment Required and quotes a price in the headers: currency, chain, address, amount, expiry." },
      { "@type": "HowToStep", name: "Pay", text: "The agent's wallet signs an authorization for exactly that amount and repeats the request with the payment attached (x402 PAYMENT-SIGNATURE, or MPP Authorization: Payment)." },
      { "@type": "HowToStep", name: "Get", text: "The server verifies, does the work, settles the payment on chain, and returns the answer with a receipt." },
    ],
  };
  const orgLd = siteOrgLd(baseUrl);
  // No BreadcrumbList: the deck is full screen and shows no trail, and the
  // structured data only describes what a reader sees.
  const body = `
<div class="s101-wrap" id="s101" data-count="${SLIDES.length}">
${slides}
</div>
<div class="s101-bar">
  <span class="on-panel"><button type="button" class="btn btn-secondary btn-sm" id="s101-prev">&larr; prev</button> <button type="button" class="btn btn-secondary btn-sm" id="s101-next">next &rarr;</button> <button type="button" class="btn btn-secondary btn-sm" id="s101-notes-toggle">notes (N)</button> <button type="button" class="btn btn-secondary btn-sm" id="s101-print">print (P)</button></span>
  <span class="s101-progress" id="s101-progress">1 / ${SLIDES.length}</span>
  <span>x402 and MPP 101 &middot; ${ownHost()}/101</span>
</div>
<script src="/js/x402-101.js" defer></script>
${recapFigure ? paidCallScript() : ""}
${ledgerFooterCompact()}`;
  return ledgerShell({
    title, description, canonical, baseUrl, activePath: "/what-is-x402", extraCss: CSS + PAID_CALL_CSS,
    jsonLd: [orgLd, howToLd],
    body,
  });
}
