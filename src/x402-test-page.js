// /x402-test - point your x402 client at us and find out exactly why it failed.
//
// WHY THIS PAGE EXISTS. We built a full payment-refusal classifier in August
// (src/payment-reject.js) and wired it into the 402 body, so a client that
// cannot pay us already gets told which field is wrong, in that response,
// free. Nothing pointed developers at it: this page is where a developer
// testing a client finds that diagnosis.
//
// The reason table is DERIVED from the classifier's own exported list, and a
// test scans that module for `reason:` literals, so this page cannot end up
// teaching a vocabulary the server no longer speaks.
import { siteOrgRef } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { REJECTION_REASONS } from "./payment-reject.js";
import { COMPACT_REQUEST_EXAMPLE, paymentRequiredCompactEnabled } from "./payment-required-compact.js";
import { termsFields } from "./payment-required-body.js";
import { creditsSalesEnabled } from "./credits-sales.js";

import { repoUrl } from "./repo-link.js";
import { mppOfferGateSentenceIfOffered } from "./mpp-offers.js";
import { articleDates } from "./page-dates.js";
// The cheapest real route we sell: pure CPU, a fraction of a cent, no upstream
// to burn. A conformance probe should cost the buyer nothing to get wrong and
// almost nothing to get right.
const PROBE_PATH = "/api/hash";
const PROBE_PRICE = "$0.001";

const X402_TEST_CSS = `
.xt-head{border-bottom:1px solid var(--hairline);}
.xt-head-in{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);}
.xt-h1{color:var(--ink);max-width:var(--measure)}
.xt-lede{font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0;}
.xt-sec{max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) 0;}
.xt-sec.xt-sec-first{padding-top:var(--sp-7);}
.xt-sec.xt-sec-last{padding:var(--sp-7) var(--sp-6) var(--sp-8);}
.xt-h2{font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-4);color:var(--ink);}
.xt-p{font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-4h);}
.xt-sec .ml-code{margin:0 0 var(--sp-4h);}
.xt-tw{overflow-x:auto;}
.xt-table{border-collapse:collapse;width:100%;max-width:var(--measure);}
.xt-reason{padding:var(--sp-2) var(--sp-3h) var(--sp-2) 0;vertical-align:top;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);white-space:nowrap;}
.xt-means{padding:var(--sp-2) 0;vertical-align:top;font-size:var(--fs-base);line-height:1.6;color:var(--muted);}
.xt-links{display:flex;gap:var(--sp-4h);flex-wrap:wrap;margin-bottom:var(--sp-2);}
.xt-link{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--ink);padding-bottom:var(--sp-0h);}
.xt-cta{background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-7) var(--sp-7);border-radius:var(--radius);}
.xt-cta-h2{font-weight:700;font-size:var(--fs-2xl);line-height:1.05;letter-spacing:-.025em;margin:0 0 var(--sp-3h);color:var(--on-panel);}
.xt-cta-p{font-size:var(--fs-lg);line-height:1.6;color:var(--on-panel-muted);margin:0 0 var(--sp-5);max-width:var(--measure);}
.xt-cta-acts{display:flex;gap:var(--sp-3);flex-wrap:wrap;}
@media (max-width:600px){.xt-head-in,.xt-sec,.xt-sec.xt-sec-last{padding-left:var(--sp-4);padding-right:var(--sp-4);}}
`;

export function x402TestPage(baseUrl) {
  const canonical = `${baseUrl}/x402-test`;
  // The terms fields every mirrored 402 body carries (src/payment-required-body.js).
  const sampleTerms = termsFields(`${baseUrl}/terms`);
  const title = "Test your x402 client";
  const description =
    "Point any x402 or MPP client at a real paid endpoint and see exactly why its payment was refused. Free, since a refused x402 payment never settles.";

  const pre = (s) => codeBlock(s);
  // Which clients get the x402 offer alone (src/mpp-offer-gate.js).
  const offerGate = mppOfferGateSentenceIfOffered({ code: (s) => `<code>${esc(s)}</code>` });

  const rows = REJECTION_REASONS.map((r) => `
    <tr>
      <td class="xt-reason">${esc(r.reason)}</td>
      <td class="xt-means">${esc(r.means)}</td>
    </tr>`).join("");

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Test your x402 client", "/x402-test"]]);
  const body = `
<header class="xt-head">
  <div class="xt-head-in">
    ${crumbs.nav}
    <h1 class="ml-h1-display xt-h1">Test your x402 client against a real endpoint.</h1>
    <p class="xt-lede">Each refusal names the fault: a field that differs from the offer, the schemes and networks the route takes, a wrong amount or validity window. Refusals are free, since an error status cancels an x402 settlement; a call that works costs ${esc(PROBE_PRICE)}.</p>
  </div>
</header>

<section class="xt-sec xt-sec-first">
  <h2 class="xt-h2">1. Get a challenge</h2>
  <p class="xt-p">Any paid route answers one. This is the cheapest: pure computation, no upstream.</p>
  ${pre(`curl -sD - -X POST ${baseUrl}${PROBE_PATH} \\\n  -H 'content-type: application/json' \\\n  -d '{"text":"hello"}'`)}
  <p class="xt-p">The terms are in the <code>PAYMENT-REQUIRED</code> response header as base64 JSON, which is where the x402 v2 spec puts them, and the JSON body carries the same object, so a client that reads either one finds the offer. The header is authoritative. MPP clients get <code>WWW-Authenticate: Payment</code> challenges on the same response.${offerGate ? ` ${offerGate}` : ""}</p>
</section>

<section class="xt-sec">
  <h2 class="xt-h2">2. Pay it, and read the refusal</h2>
  <p class="xt-p">Retry with your client's <code>PAYMENT-SIGNATURE</code> header. If it is wrong, the 402 body carries a <code>reason</code>, a <code>hint</code> in words, and a <code>retry</code> telling you what kind of change is needed, ahead of the same offer the header carries. The header's one-line <code>error</code> is left out of a refusal's body, so a client that reads <code>error</code> first reads the hint instead. Here is a real one, with the offer trimmed. A route that also takes proof-of-work puts an <code>altPayment</code> pointer first. <code>terms</code> names the terms a payment is made under.${creditsSalesEnabled() ? " On a route a prepaid credits key pays, <code>cardCredits</code> gives the page that sells credits by card, for a caller with no wallet." : ""}${paymentRequiredCompactEnabled() ? ` <code>paymentRequiredHeader</code> gives the header's size and how to ask for a compact one (<code>${esc(COMPACT_REQUEST_EXAMPLE)}</code>) when a client's parser caps a header line near 8 KB.` : ""}</p>
  ${pre(`{
  "reason": "unsupported-scheme",
  "hint": "Scheme \\"lightning\\" is not offered on this route. Offered: exact.",
  "retry": "choose-offered-option",
  "x402Version": 2,
  "resource": { ... },
  "accepts": [ ... ],
  "extensions": { ... },
  "terms": ${JSON.stringify(sampleTerms.terms)},
  "termsNote": ${JSON.stringify(sampleTerms.termsNote)}${paymentRequiredCompactEnabled() ? `,
  "paymentRequiredHeader": { ... }` : ""}
}`)}
  <p class="xt-p">Field <em>names</em> are echoed so you can compare them; values never are. A payment header is a credential.</p>
</section>

<section class="xt-sec">
  <h2 class="xt-h2">The reasons this server names</h2>
  <p class="xt-p">A refusal can also carry the facilitator's own code, such as <code>permit2_invalid_nonce</code>.</p>
  <div class="xt-tw">
    <table class="xt-table"><tbody>${rows}</tbody></table>
  </div>
</section>

<section class="xt-sec">
  <h2 class="xt-h2">3. When it works</h2>
  <p class="xt-p">You get a 200, the tool's answer, and a <code>PAYMENT-RESPONSE</code> receipt naming the settlement transaction, verifiable on the chain you paid on without asking us. At that point your client is integrated with the whole catalog: the same credential pays for 500+ tools, flat model tiers and a metered tier on four wires, embeddings, images, speech and finished reports.</p>
  <p class="xt-p">If a receipt says a payment settled and the call still failed to deliver, that payment is recorded as owed and repaid to the paying wallet after review. Check any payment by its settlement transaction at <code>GET /api/refunds/lookup?tx=&lt;hash&gt;</code>: free, and it answers with the refund status and, once sent, our refund transaction.</p>
  <div class="xt-links ml-taprow">
    <a href="/api/pricing" class="xt-link">every route and price →</a>
    <a href="/.well-known/x402" class="xt-link">the service manifest →</a>
    <a href="/guides/x402-and-mpp" class="xt-link">how the paywall settles →</a>
    <a href="/api/pow" class="xt-link">free tier, no wallet →</a>
  </div>
</section>

<section class="xt-sec xt-sec-last">
  <div class="ml-cta-panel xt-cta">
    <h2 class="xt-cta-h2">If the refusal looks wrong, it may be ours.</h2>
    <p class="xt-cta-p">A refusal we cannot classify is as likely to be a defect on this server as a fault in your client, and we would rather hear about it than have you work around it. Two of the classes in the table above exist because someone outside told us their client was being refused for a reason that turned out to be ours.</p>
    <div class="xt-cta-acts">
      <a class="btn btn-secondary on-panel" href="${repoUrl("issues/new")}">Tell us →</a>
      <a class="btn btn-secondary on-panel" href="/status">Uptime, measured outside</a>
    </div>
  </div>
</section>
${ledgerFooterCompact()}`;

  const jsonLd = [
    crumbs.ld,
    { "@type": "TechArticle", "@id": canonical, headline: title, description, author: siteOrgRef(baseUrl), publisher: siteOrgRef(baseUrl) },
  ];
  const extraCss = X402_TEST_CSS;
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/x402-test", extraCss, jsonLd, body, article: articleDates("/x402-test") });
}
