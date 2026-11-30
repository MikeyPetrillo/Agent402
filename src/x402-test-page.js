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
import { ledgerShell, ledgerFooterCompact, esc, codeBlock } from "./ledger-chrome.js";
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

export function x402TestPage(baseUrl) {
  const canonical = `${baseUrl}/x402-test`;
  // The terms fields every mirrored 402 body carries (src/payment-required-body.js).
  const sampleTerms = termsFields(`${baseUrl}/terms`);
  const title = "Test your x402 client";
  const description =
    "Point any x402 or MPP client at a real paid endpoint and see exactly why its payment was refused. Free, since a refused x402 payment never settles.";

  const mono = "font-family:var(--font-mono);font-size:var(--fs-sm);";
  const pre = (s) => codeBlock(s, { style: "margin:0 0 18px" });
  // Which clients get the x402 offer alone (src/mpp-offer-gate.js).
  const offerGate = mppOfferGateSentenceIfOffered({ code: (s) => `<code>${esc(s)}</code>` });

  const rows = REJECTION_REASONS.map((r) => `
    <tr>
      <td style="padding:10px 14px 10px 0;vertical-align:top;${mono}color:var(--ink);white-space:nowrap;">${esc(r.reason)}</td>
      <td style="padding:10px 0;vertical-align:top;font-size:var(--fs-base);line-height:1.6;color:var(--muted);">${esc(r.means)}</td>
    </tr>`).join("");

  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:52px 30px 44px;">
    <nav aria-label="Breadcrumb" style="${mono}font-size:var(--fs-xs);color:var(--faint);margin-bottom:22px;">
      <a href="/" style="color:var(--muted);text-decoration:none;">agent402</a> / <span style="color:var(--ink);">test your x402 client</span>
    </nav>
    <h1 style="font-family:var(--font-display);font-weight:400;letter-spacing:-.01em;font-size:var(--fs-5xl);line-height:.96;margin:0 0 22px;color:var(--ink);max-width:900px;">Test your x402 client against a real endpoint.</h1>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:820px;margin:0;">Every refusal here tells you what was actually wrong: which field differs from what was advertised, which schemes and networks the route offers, whether the amount or the validity window is the problem. Refusals are free, because an error status cancels an x402 settlement. A call that works costs ${esc(PROBE_PRICE)}.</p>
  </div>
</header>

<section style="max-width:1180px;margin:0 auto;padding:44px 30px 0;">
  <h2 style="font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 16px;color:var(--ink);">1. Get a challenge</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:820px;margin:0 0 18px;">Any paid route answers one. This is the cheapest: pure computation, no upstream.</p>
  ${pre(`curl -sD - -X POST ${baseUrl}${PROBE_PATH} \\\n  -H 'content-type: application/json' \\\n  -d '{"text":"hello"}'`)}
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:820px;margin:0 0 18px;">The terms are in the <code>PAYMENT-REQUIRED</code> response header as base64 JSON, which is where the x402 v2 spec puts them, and the JSON body carries the same object, so a client that reads either one finds the offer. The header is authoritative. MPP clients get <code>WWW-Authenticate: Payment</code> challenges on the same response.${offerGate ? ` ${offerGate}` : ""}</p>
</section>

<section style="max-width:1180px;margin:0 auto;padding:36px 30px 0;">
  <h2 style="font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 16px;color:var(--ink);">2. Pay it, and read the refusal</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:820px;margin:0 0 18px;">Retry with your client's <code>PAYMENT-SIGNATURE</code> header. If it is wrong, the 402 body carries a <code>reason</code>, a <code>hint</code> in words, and a <code>retry</code> telling you what kind of change is needed, ahead of the same offer the header carries. The header's one-line <code>error</code> is left out of a refusal's body, so a client that reads <code>error</code> first reads the hint instead. Here is a real one, with the offer trimmed. A route that also takes proof-of-work puts an <code>altPayment</code> pointer first. <code>terms</code> names the terms a payment is made under.${creditsSalesEnabled() ? " On a route a prepaid credits key pays, <code>cardCredits</code> gives the page that sells credits by card, for a caller with no wallet." : ""}${paymentRequiredCompactEnabled() ? ` <code>paymentRequiredHeader</code> gives the header's size and how to ask for a compact one (<code>${esc(COMPACT_REQUEST_EXAMPLE)}</code>) when a client's parser caps a header line near 8 KB.` : ""}</p>
  ${pre(`{
  "reason": "unsupported-scheme",
  "hint": "Scheme \\"lightning\\" is not offered on this route. Offered: exact, upto.",
  "retry": "choose-offered-option",
  "x402Version": 2,
  "resource": { ... },
  "accepts": [ ... ],
  "extensions": { ... },
  "terms": ${JSON.stringify(sampleTerms.terms)},
  "termsNote": ${JSON.stringify(sampleTerms.termsNote)}${paymentRequiredCompactEnabled() ? `,
  "paymentRequiredHeader": { ... }` : ""}
}`)}
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:820px;margin:0 0 18px;">Field <em>names</em> are echoed so you can compare them; values never are. A payment header is a credential.</p>
</section>

<section style="max-width:1180px;margin:0 auto;padding:36px 30px 0;">
  <h2 style="font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 16px;color:var(--ink);">Every reason this server emits</h2>
  <div style="overflow-x:auto;">
    <table style="border-collapse:collapse;width:100%;max-width:960px;"><tbody>${rows}</tbody></table>
  </div>
</section>

<section style="max-width:1180px;margin:0 auto;padding:36px 30px 0;">
  <h2 style="font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 16px;color:var(--ink);">3. When it works</h2>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:820px;margin:0 0 18px;">You get a 200, the tool's answer, and a <code>PAYMENT-RESPONSE</code> receipt naming the settlement transaction, verifiable on the chain you paid on without asking us. At that point your client is integrated with the whole catalog: the same credential pays for 500+ tools, flat model tiers and a metered tier on four wires, embeddings, images, speech and finished reports.</p>
  <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:820px;margin:0 0 18px;">If a receipt says a payment settled and the call still failed to deliver, that payment is recorded as owed and repaid to the paying wallet after review. Check any payment by its settlement transaction at <code>GET /api/refunds/lookup?tx=&lt;hash&gt;</code>: free, and it answers with the refund status and, once sent, our refund transaction.</p>
  <div style="display:flex;gap:18px;flex-wrap:wrap;margin-bottom:8px;">
    <a href="/api/pricing" style="${mono}color:var(--ink);text-decoration:none;border-bottom:1px solid var(--ink);padding-bottom:1px;">every route and price →</a>
    <a href="/.well-known/x402" style="${mono}color:var(--ink);text-decoration:none;border-bottom:1px solid var(--ink);padding-bottom:1px;">the service manifest →</a>
    <a href="/guides/x402-and-mpp" style="${mono}color:var(--ink);text-decoration:none;border-bottom:1px solid var(--ink);padding-bottom:1px;">how the paywall settles →</a>
    <a href="/api/pow" style="${mono}color:var(--ink);text-decoration:none;border-bottom:1px solid var(--ink);padding-bottom:1px;">free tier, no wallet →</a>
  </div>
</section>

<section style="max-width:1180px;margin:0 auto;padding:44px 30px 56px;">
  <div class="ml-cta-panel" style="background:var(--panel);border:1px solid var(--hairline);padding:44px 40px;">
    <h2 style="font-weight:700;font-size:var(--fs-2xl);line-height:1.05;letter-spacing:-.025em;margin:0 0 14px;color:var(--on-panel);">If the refusal looks wrong, it may be ours.</h2>
    <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--on-panel-muted);margin:0 0 24px;max-width:640px;">A refusal we cannot classify is as likely to be a defect on this server as a fault in your client, and we would rather hear about it than have you work around it. Two of the classes in the table above exist because someone outside told us their client was being refused for a reason that turned out to be ours.</p>
    <div style="display:flex;gap:11px;flex-wrap:wrap;">
      <a class="btn btn-secondary on-panel" href="${repoUrl("issues/new")}">Tell us →</a>
      <a href="/status" style="background:transparent;border:1.5px solid var(--panel-rule-2);color:var(--on-panel);${mono}font-weight:700;font-size:var(--fs-md);text-decoration:none;padding:13px 24px;">UPTIME, MEASURED OUTSIDE</a>
    </div>
  </div>
</section>
${ledgerFooterCompact()}`;

  const jsonLd = [
    { "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Agent402", item: `${baseUrl}/` }, { "@type": "ListItem", position: 2, name: "Test your x402 client", item: canonical }] },
    { "@type": "TechArticle", "@id": canonical, headline: title, description, author: siteOrgRef(baseUrl), publisher: siteOrgRef(baseUrl) },
  ];
  const extraCss = `@media (max-width:900px){h1{font-size:var(--fs-3xl)!important}}`;
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/x402-test", extraCss, jsonLd, body, article: articleDates("/x402-test") });
}
