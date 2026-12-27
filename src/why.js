// "Why pay here" - what is actually different about paying here, every claim
// linked to the surface that proves it. Rendered in full as the #why section of
// /docs (src/ledger-docs.js); the home page's #why shows three short claims
// (whyHomeClaims) that link there. `t` is the row heading (one line at desktop
// width), `s` the one-sentence row text, `h` + `p` the full claim behind "how it
// works". `links` (at most two) sit on the row; `more` sit inside the expander.
// scripts/test-wrap-quality.js measures the rows in Chromium. /why answers a 301 to /docs#why. The agent-facing
// surfaces (llms.txt, MCP instructions, package READMEs) point at it, so the
// points live in ONE place and read the same everywhere. First-party
// claims only: no comparisons, no third-party names, evergreen "500+" counts.
import { isHostedService } from "./operator-identity.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { esc } from "./ledger-chrome.js";
import { routingProofSentence } from "./routing-proof.js";
import { RAILS_COUNT, liveRails, countWord } from "./rails.js";
import { STRIPE_MIN_USD } from "./mpp-stripe.js";
import { MAX_FULL_PER_SUB_30D } from "./monitor-scheduler.js";

import { REPO_URL } from "./repo-link.js";
import { LATE_SETTLE_EXCEPTION, UNCONFIRMED_RECEIPT_EXCEPTION } from "./front-door.js";
import { ERC8004_AGENT_ID } from "./tools/a2a-card.js";
// A paragraph break inside a point's text `p`: the wiki page prints it as a
// blank line, the /docs details as a new <p>, and the one-line surfaces as a space.
const WHY_PARAGRAPH = "\n\n";
/** A point's text on one line. */
function whyTextFlat(text) { return String(text).split(WHY_PARAGRAPH).join(" "); }

export const WHY_POINTS = [
  {
    id: "actual",
    kicker: "01 / PRICE",
    t: "Pay for usage, under a quoted ceiling.",
    h: "Pay for what the model used, with the ceiling quoted first.",
    s: "Metered calls quote a ceiling; upto settles usage plus the quote's fixed part, with a receipt on each settled call.",
    p: "On the metered gateway every 402 quotes this exact request from its own body. A wallet that can pay with the upto scheme settles actual usage plus the per-request fixed part the quote carries, under that ceiling; provider discounts such as prompt-cache reads pass through. Every settled x402 or MPP response carries a receipt. A JSON answer bought with an EVM wallet can then be attested on Base by that same wallet: `POST /api/attest` with the settlement transaction writes an Ethereum Attestation Service record of the tool, the response digest and the payment, from our wallet, so an agent can prove afterwards what it acted on. Streamed and binary answers carry no digest, and wallet-scoped routes such as memory are never attested.",
    links: [["/tools/v1-chat-metered", "the metered tier"], ["/guides/openclaw-model-provider", "OpenClaw setup"]],
    more: [],
  },
  {
    id: "never-charged",
    kicker: "02 / FAILURE",
    t: "A failed x402 call is not charged.",
    h: "A failed x402 call is not charged, and the response shows it.",
    s: "Settlement runs after the answer and an error cancels it; a keyed retry replays the paid answer instead of paying twice.",
    p: `Settlement runs after the handler answers and an error status cancels it, so a failed call is answered with no payment receipt, or with a receipt marked success:false, and is not charged.${SETTLE_FIRST_SENTENCE ? ` ${SETTLE_FIRST_SENTENCE} A call paid before it ran answers \`charged: true\`.` : ""} ${LATE_SETTLE_EXCEPTION} ${UNCONFIRMED_RECEIPT_EXCEPTION}${WHY_PARAGRAPH}A retry that carries the same idempotency key and the same payment credential replays the paid answer instead of paying again. A settled receipt on an error response is detected by our own alarm and recorded as a debt in a refund ledger, never written off silently. A Tempo push payment is sent before the call runs, so a call that then fails or is not served is recorded as a refund owed the same way. Anyone holding the settlement transaction can check it for free at \`/api/refunds/lookup\` and see our refund transaction once it is sent.`,
    links: [["/x402-test", "check a payment"], ["/guides/x402-and-mpp", "how it settles"]],
    more: [],
  },
  {
    id: "one-key",
    kicker: "03 / ONE KEY",
    t: "One key buys everything.",
    h: "One key buys everything.",
    s: "One wallet pays for LLM tiers on four wires, embeddings, images, speech, 500+ tools and finished reports.",
    p: "The same wallet pays for flat LLM tiers and a metered tier on four wires (OpenAI chat, OpenAI Responses, Anthropic Messages, Gemini generateContent), embeddings, rerank, images, video, speech, transcription, grounded answers with citations, 500+ tools and finished reports, and an EVM wallet also keys its own memory. One paywall, one key.",
    links: [["/tools", "tools"], ["/v1/models", "gateway models"]],
    more: [["/reports", "reports"]],
  },
  {
    id: "no-wallet",
    kicker: "04 / NO WALLET",
    // Getters: while credits are on sale the card route leads (src/credits-sales.js).
    get t() { return creditsSalesEnabled() ? "Most paid tools need no wallet." : "Some calls need no wallet."; },
    get h() { return this.t; },
    get s() { return creditsSalesEnabled() ? "Card credits pay for most paid tools, and proof-of-work pays for the pure-CPU ones." : "Proof-of-work pays for the pure-CPU tools, and cards pay over MPP and at report checkout."; },
    // A getter: the count is the live offer when the page is served (src/rails.js).
    get p() { return `${creditsSalesEnabled() ? "Prepaid credits bought by card pay for most paid tools from one balance, with no wallet and nothing to sign. " : ""}Proof-of-work pays for the pure-CPU tools, cards over MPP pay any route priced at $${STRIPE_MIN_USD.toFixed(2)} or more, and card checkout sells the finished reports, beside ${RAILS_COUNT} and native MPP on Tempo. An agent with a wallet never needs an account.`; },
    get links() { return [creditsSalesEnabled() ? ["/credits", "buy credits"] : ["/pricing", "ways to pay"], ["/reports", "card checkout"]]; },
    more: [],
  },
  {
    id: "deliverables",
    kicker: "05 / DELIVERABLES",
    t: "Finished work, ready to use.",
    h: "Finished work, ready to use.",
    // The monitor sentences and link read the wind-down switch at render time.
    get s() { return `Dossiers, 13F holdings, filing reports, domain audits and deep research from live sources${monitorSalesEnabled() ? "; monitors re-run them on change" : ""}.`; },
    get p() { return `Company dossiers, insider flow, 13F holdings, filing reports, IPO digests, domain audits, token risk, deep research, market briefs, recall watch and a professional article package, grounded in live sources, most with a downloadable data appendix.${monitorSalesEnabled() ? ` Monitors check for free on a schedule and re-run the paid report when the facts change, up to ${MAX_FULL_PER_SUB_30D} full reports in any 30 days; past that a change arrives as an alert.` : ""}`; },
    get links() { return monitorSalesEnabled() ? [["/reports", "report products"], ["/monitors", "monitors"]] : [["/reports", "report products"]]; },
    more: [],
  },
  {
    id: "route",
    kicker: "06 / ROUTING",
    t: "We source from other sellers.",
    h: "We source from other sellers.",
    s: "Route-and-execute buys the result from the best seller, ours or anyone else's, under one receipt.",
    p: `Route-and-execute resolves a task to the best seller across the whole ecosystem, ours or anyone else's, buys the result from that seller with our own wallet and sells it to the agent under one receipt. ${routingProofSentence()}`,
    links: [["/tools/route-execute", "route-and-execute"], ["/marketplace", "the seller index"]],
    more: [],
  },
  {
    id: "proof",
    kicker: "07 / PROOF",
    t: "Everything is checkable.",
    h: "Everything is checkable.",
    s: isHostedService() ? "Outside uptime probes, a daily real-money canary, published transactions, open source and an on-chain operator identity." : "Published transactions, open source, a declared answer shape.",
    p: `${isHostedService() ? "Uptime is observed by two probes outside production, a real-money canary buys through every on-chain rail daily, transactions are" : "Transactions are"} published by rail and by wire, and the whole server is open source and self-hostable. The deterministic tools are pure code with no model in their path (parsers, hashes, math, a real browser), and the ones that DO run a model are named rather than blended in: the \`/v1\` gateway tiers, the report products, the image, speech, transcription, embedding and AI-answer tools, the Decide planner, and the judgment model that can pick among the router's shortlisted candidates. Every 402 also carries the SHAPE of the answer before you pay: its first x402 accept declares an outputSchema, so an agent can check what came back against what was promised instead of taking a status code on trust.${isHostedService() ? ` The operator is identified on-chain too: Agent402 is agent ${ERC8004_AGENT_ID} in the ERC-8004 Identity Registry on Base, and \`/.well-known/agent-registration.json\` is the record that registration points at, beside an A2A agent card at \`/.well-known/agent-card.json\`. So an agent can resolve who serves this catalog from the chain rather than from this page.` : ""}`,
    links: [["/proof", "receipts"], ["/status", "status"]],
    more: [["/revenue", "transactions"], ["/.well-known/agent-registration.json", "on-chain identity"], [REPO_URL, "source"]],
  },
];

/** The other ways to give an agent tools, side by side: rendered in
 * /docs#why-compare and on /compare (src/search-landings.js). Category labels
 * only: no product or vendor is named. */
export const WHY_COMPARE = {
  cols: ["Here", "Building it yourself", "Calling each provider directly"],
  rows: [
    ["Getting started", "One MCP add or one HTTP call", "Write, host and monitor each handler", "An account and an API key per provider"],
    ["Paying", "Per call over x402 or MPP; proof-of-work for the pure-CPU tools", "Billing is yours to build", "A plan or a prepaid balance per provider"],
    ["Finding a tool", "A searchable catalog and /api/find", "Only what you have built", "Each provider's own docs"],
    ["Errors and retries", "One JSON error shape; a keyed retry replays the paid answer", "Yours to design", "A format per provider"],
    ["Running it", "Hosted, or self-host it: the server is open source", "Yours to run", "Each provider's own uptime"],
  ],
};

/** One-line-per-point plain text for agent surfaces (llms.txt, MCP instructions). */
export function whyPointsPlain() {
  return WHY_POINTS.map((w) => `${w.h} ${whyTextFlat(w.p)}`);
}

/** JSON-LD for the #why section: the points as an ItemList anchored
 * on /docs, where the full rows render. */
export function whyJsonLd(baseUrl) {
  const at = `${baseUrl}/docs`;
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${at}#why`,
    name: `Why pay here: ${countWord(WHY_POINTS.length)} things that are different about Agent402`,
    itemListElement: WHY_POINTS.map((w, i) => ({ "@type": "ListItem", position: i + 1, name: w.h, description: whyTextFlat(w.p), url: `${at}#why-${w.id}` })),
  };
}

/** CSS for the #why rows and table (appended to the /docs extraCss). */
export const WHY_SECTION_CSS = `
  #why, #why-compare, .why-pt { scroll-margin-top: 90px; }
  .why-list { border-top:1px solid var(--hairline); }
  .why-pt { display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:var(--sp-2) var(--sp-7);padding:var(--sp-4h) 0;border-bottom:1px solid var(--hairline); }
  .why-pt .why-k { font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);white-space:nowrap;margin:0 0 var(--sp-1); }
  .why-pt h3 { font-weight:600;font-size:var(--fs-lg);line-height:1.3;letter-spacing:-.01em;margin:0;color:var(--ink); }
  .why-pt .why-body { display:flex;flex-direction:column;gap:var(--sp-2);min-width:0; }
  .why-pt .why-body > p { font-size:var(--fs-md);line-height:1.55;color:var(--muted);margin:0;max-width:var(--measure); }
  .why-pt .why-row { display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--sp-1) var(--sp-5); }
  .why-pt .why-row > * { white-space:nowrap; }
  .why-pt .why-row > details { white-space:normal; }
  /* details takes its own line under the proof links, so the row never ends on it alone. */
  .why-pt .why-row > details { flex-basis:100%; }
  .why-pt a.why-proof { display:inline-flex;align-items:flex-end;min-height:24px;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--dash); }
  .why-pt details summary { cursor:pointer;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);list-style:none; }
  .why-pt details summary::-webkit-details-marker { display:none; }
  .why-pt details[open] summary { margin-bottom:var(--sp-2); }
  .why-pt details[open] summary.ml-tap { margin-bottom:var(--sp-1); }
  .why-pt details p { font-size:var(--fs-sm);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-2);max-width:var(--measure); }
  .why-pt details p strong { color:var(--ink);font-weight:500; }
  @media (max-width:900px){ .why-pt { grid-template-columns:minmax(0,1fr);gap:var(--sp-2); } }
  .why-cmp-wrap { overflow-x:auto;border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius); }
  .why-cmp { width:100%;min-width:640px;border-collapse:collapse;margin:0;font-size:var(--fs-md); }
  .why-cmp th, .why-cmp td { text-align:left;vertical-align:top;padding:var(--sp-3) var(--sp-4);border-bottom:1px solid var(--hairline); }
  .why-cmp thead th { font-family:var(--font-mono);font-size:var(--fs-2xs);font-weight:500;letter-spacing:.12em;text-transform:uppercase;color:var(--faint);white-space:nowrap; }
  .why-cmp tbody tr:nth-child(even) th, .why-cmp tbody tr:nth-child(even) td { background:var(--card-zebra); }
  .why-cmp tbody tr:last-child th, .why-cmp tbody tr:last-child td { border-bottom:none; }
  .why-cmp tbody th { font-weight:600;color:var(--ink);white-space:nowrap; }
  .why-cmp td { color:var(--muted); }
  .why-cmp td.why-cmp-here { color:var(--ink); }
  @media (max-width:600px){ .why-cmp td { min-width:150px; } }`;

/** The comparison table under the points, in its own scroll wrapper. */
function whyCompareHtml() {
  const head = `<tr><th scope="col">Task</th>${WHY_COMPARE.cols.map((c) => `<th scope="col">${esc(c)}</th>`).join("")}</tr>`;
  const rows = WHY_COMPARE.rows.map(([label, ...cells]) => `<tr><th scope="row">${esc(label)}</th>${cells.map((c, i) => `<td${i === 0 ? ' class="why-cmp-here"' : ""}>${esc(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="why-cmp-wrap" tabindex="0" aria-label="Comparison table, scrolls sideways on narrow screens"><table class="why-cmp"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
}

/** The rows, each a kicker and a one-line heading on the left; on the
 * right one sentence, at most two proof links, and the full claim (with any
 * further proof links) behind "details". */
/** A point's text as HTML: escaped, with a `field` in backticks set as code,
 *  and each paragraph break closing one <p> and opening the next (the caller
 *  wraps the whole in one <p>). */
export function whyTextHtml(text) { return String(text).split(WHY_PARAGRAPH).map((t) => esc(t).replace(/`([^`<]+)`/g, "<code>$1</code>")).join("</p><p>"); }
function whyPointsHtml() {
  const linkHtml = ([href, label]) => `<a class="why-proof" href="${esc(href)}">${esc(label)} &rarr;</a>`;
  return WHY_POINTS.map((w) => `
    <div class="why-pt" id="why-${esc(w.id)}">
      <div><div class="why-k">${esc(w.kicker)}</div><h3>${esc(w.t)}</h3></div>
      <div class="why-body">
        <p>${esc(w.s)}</p>
        <div class="why-row">${w.links.map(linkHtml).join("")}<details><summary class="ml-tap">details +</summary><p><strong>${esc(w.h)}</strong> ${whyTextHtml(w.p)}</p>${w.more.length ? `<div class="why-row">${w.more.map(linkHtml).join("")}</div>` : ""}</details></div>
      </div>
    </div>`).join("");
}

/** The full "Why pay here" section, on /docs#why: the rows, then the
 * side-by-side table. The home page shows three short claims that link here. */
export function whyDocsSectionHtml() {
  return `<section id="why">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-3);color:var(--ink);">Why pay here.</h2>
      <p style="font-size:var(--fs-md);color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);">${countWord(WHY_POINTS.length).replace(/^./, (c) => c.toUpperCase())} claims, each linked to the surface that proves it.</p>
      <div class="why-list">${whyPointsHtml()}
      </div>
      <details class="doc-more" id="why-compare" style="margin-top:var(--sp-6);"><summary>Side by side with the other ways in</summary>
      ${whyCompareHtml()}
      </details>
      </section>
`;
}

/** The home page's three claims: a short heading and one sentence each, read
 * from the same sources as the full rows, each linking its proof. `note` is a
 * shared sentence the card prints under its line (the settle-first exception
 * beside the failed-call claim; empty when settle-first is off). */
export function whyHomeClaims({ mpp = true } = {}) {
  return [
    { id: "never-charged", t: WHY_POINTS.find((w) => w.id === "never-charged").t, s: "An error cancels settlement; a Tempo payment sent first is recorded as a refund owed.", note: SETTLE_FIRST_SENTENCE, link: ["/docs#why-never-charged", "how it settles"] },
    creditsSalesEnabled()
      ? { id: "one-key", t: "One card balance or one wallet.", s: "A wallet pays 500+ tools, model tiers, media and reports per call; prepaid credits bought by card pay most of them.", link: ["/docs#why-one-key", "what it covers"] }
      : { id: "one-key", t: "One wallet pays for all of it.", s: "500+ tools, model tiers, media and reports, each paid per call from the same wallet.", link: ["/docs#why-one-key", "what it covers"] },
    { id: "chains", t: isHostedService() ? `Pay on ${liveRails().length} chains or over MPP.` : `Pay on ${liveRails().length === 1 ? `one network, ${liveRails()[0].name}` : `${liveRails().length} networks`}${mpp ? ", or over MPP" : ""}.`, s: "Every settled x402 call returns a receipt naming its chain transaction, or its batch transfer id.", link: ["/proof", "receipts"] },
  ];
}
