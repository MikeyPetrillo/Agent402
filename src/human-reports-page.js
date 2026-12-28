// Served pages for the human front door: the checkout page (/reports) and the
// report-delivery page (/r/:sessionId and /m/:reportId). Rendered through the
// shared ledger shell (2026-08-22 redesign) so they carry the site's nav,
// footer, tokens, fonts and SEO head like every other page; the page-level
// classes below are consumed by assets/js/reports.js and report-view.js
// (keep the class names stable - the scripts select on them).
import { brandName } from "./own-copy.js";
import { operatorIdentity } from "./operator-identity.js";
import { sellerOrgLd } from "./site-org.js";
import { maxOf, minOf } from "./spread-safe.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { HUMAN_PRODUCTS, NOT_ON_SALE_HERE, cardReportsOnSale } from "./human-checkout.js";
import { MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
import { sampleLinkFor, SAMPLES } from "./sample-reports.js";
// A long unbroken input (a token mint, a wallet) shows as head…tail in the
// samples list, so it never breaks mid-string; the sample page shows it whole.
const shortInput = (v) => (/^\S{25,}$/.test(String(v)) ? `${String(v).slice(0, 6)}…${String(v).slice(-4)}` : String(v));
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbNav, breadcrumbNavFromLd, breadcrumbTrail, HOME_CRUMB, sepRowCss } from "./ledger-chrome.js";
import { monitorMapJson } from "./report-upgrade.js";
import { priceUsdFor } from "./report-tiers.js";
import { INSIDER_TIERS, INSIDER_DEFAULT_DAYS } from "./tools/insider-flow-kit.js";
import { RECALL_TIERS } from "./tools/recall-report-kit.js";
import { CONTRACTOR_TIERS, NOT_AFFILIATED } from "./tools/contractor-report-kit.js";
import { REPORT_MODEL_NOTE, CODE_WRITTEN_REPORT_KINDS } from "./report-disclosure.js";
import { reportDoneHtml } from "./report-prerender.js";

// One field of a product card (DESIGN.md "Forms"): a visible label tied to its
// input, the input tied to its error line by aria-describedby, and the error
// line announced when it changes. The field is marked required (the form keeps
// novalidate, so the script's own error line speaks, not the browser bubble).
// The ids are the ones the storefront scripts read.
export function cardField(id, label, placeholder = "", { upper = false, value = "", autofocus = false } = {}) {
  return `<label class="flabel" for="in-${esc(id)}">${esc(label)}</label><div class="field"><input id="in-${esc(id)}" name="input" type="text" required autocomplete="off" aria-describedby="err-${esc(id)}"${placeholder ? ` placeholder="${esc(placeholder)}"` : ""}${upper ? ' style="text-transform:uppercase"' : ""}${value ? ` value="${esc(value)}"` : ""}${autofocus ? " autofocus" : ""}></div>`;
}
export const cardError = (id) => `<div class="err" id="err-${esc(id)}" aria-live="polite"></div>`;
// Card checkout starts from the page script; with scripts off the forms cannot
// start one, so the storefronts say so in place of a button that does nothing.
export const NO_SCRIPT_CHECKOUT = `<noscript><p class="note">Checkout opens with JavaScript on.</p></noscript>`;

// How long a report takes, said once: the storefront said "about two minutes"
// while the page a buyer waits on said one to three, the deepest up to five.
export const REPORT_TURNAROUND = "one to three minutes, the deepest up to five";
const INSIDER_MAX_FILINGS = INSIDER_TIERS["insider-report"].maxFilings;
const RECALL_PER_FEED = RECALL_TIERS["recall-report"].perFeed;
const CONTRACTOR_TOP_AWARDS = CONTRACTOR_TIERS["contractor-report"].topAwards;

// Shared by /reports, /r/:id, /m/:id and the monitors pages.
/** The detail page head (DESIGN.md page templates: crumb, h1, meta, lede): a
 *  sample or shared report page, the purchase confirmations, the credits
 *  balance and spend pages, the connector sign-in and the email notices.
 *  Part of REPORTS_CSS; a page without that stylesheet takes it alone. */
export const PAGE_HEAD_CSS = `
  .page-head{margin:0}
  .page-head h1{font-family:var(--font-body);font-weight:800;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.02em;margin:0;color:var(--ink);text-wrap:balance}
  .page-head .rpt-meta{margin-top:var(--sp-3)}
  .page-head .lede{font-size:var(--fs-base);margin-top:var(--sp-3)}
  /* On a phone the meta items stack, one per row: the page head's wider column left a report's date alone on a second row. */
  @media (max-width:600px){.page-head h1{font-size:var(--fs-2xl)}.page-head .rpt-meta{flex-direction:column;align-items:flex-start}}
`;
export const REPORTS_CSS = `
  .wrap{max-width:var(--container);margin:0 auto;padding:0 var(--gutter)}
  /* Classes the page scripts write (assets/js/credits-thanks.js, monitor-thanks.js,
     report-view.js): the page policy applies no style attribute. */
  .status-left{text-align:left}.status-h1-near{margin-top:var(--sp-3)}.status-act{margin-top:var(--sp-4)}
  .mono{font-family:var(--font-mono)}.mono-wrap{overflow-wrap:anywhere}.break-all{word-break:break-all}.receipt-code{font-size:var(--fs-xs)}
  .key-box{background:var(--panel);color:var(--on-panel);padding:var(--sp-3) var(--sp-4);border-radius:var(--radius);font-family:var(--font-mono);font-size:var(--fs-sm);overflow:auto;margin:var(--sp-4) 0;user-select:all}
  .sample-buy{display:flex;gap:var(--sp-2);flex-wrap:wrap;align-items:center;margin:var(--sp-3) 0 var(--sp-5)}.sample-input{flex:1 1 240px}.sample-err{color:var(--muted);font-size:var(--fs-sm)}
  .rpt-img-prev{max-width:100%;height:auto;border:1px solid var(--hairline)}
  @media screen{#app[data-api]{min-height:100vh}}
  .eyebrow{font-family:var(--font-mono);font-size:var(--fs-xs);font-weight:500;letter-spacing:.16em;text-transform:uppercase;color:var(--faint)}
  .eyebrow-tags{display:flex;flex-wrap:wrap;row-gap:var(--sp-1)}.eyebrow-tags>span{white-space:nowrap}${sepRowCss(".eyebrow-tags", 10, { balance: true })}
  .samples-list{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--sp-2) var(--sp-6);font-size:var(--fs-md);line-height:1.45}
  .samples-list li{min-width:0}
  /* One line per entry: a long title is cut at the column's end, whole in the link's title and on the sample page. */
  .samples-list a{color:var(--ink);text-decoration:none;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  @media (max-width:600px){.samples-list a{white-space:normal}}.samples-list a:hover{color:var(--accent)}.samples-list b{font-weight:600}
  .hero{padding:var(--sp-8) 0 var(--sp-4h)}.hero h1 em{font-style:normal;color:var(--faint)}
  .lede{font-size:var(--fs-lg);line-height:1.5;color:var(--muted);max-width:var(--measure);margin:var(--sp-4) 0 0;font-weight:300}.lede b{color:var(--ink);font-weight:500}.lede>span{display:block}.lede-a{}
  .products{margin-top:var(--sp-2)}
  /* Two columns of one-line samples only where each line has the room; one column below. */
  @media (max-width:1023px){.samples-list{grid-template-columns:minmax(0,1fr)}}
  /* Cards are a flex column so the buy button sits on one baseline across a
     grid row however long the copy above it runs (the error slot takes the
     slack); the grid already stretches cards to equal height. */
  .pcard.receipt{padding-bottom:var(--sp-6)}
  .pcard{gap:0;padding:var(--sp-5);box-shadow:inset 0 1px 0 var(--card-inset),0 1px 2px rgba(0,0,0,.08)}
  .pcard .err{margin-top:auto;padding-top:var(--sp-2)}
  .pcard h3{font-weight:600;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0;color:var(--ink)}.pcard .k{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.14em;text-transform:uppercase;color:var(--faint);margin-bottom:var(--sp-2)}
  .pcard p{color:var(--muted);font-size:var(--fs-base);line-height:1.5;margin:var(--sp-2) 0 var(--sp-4);font-weight:300}
  /* Report bodies can carry markdown tables (filings, holders). Wide tables get
     their own scroll so the page body never scrolls sideways. */
  .tablewrap{overflow-x:auto;margin:var(--sp-3h) 0;border:1px solid var(--hairline);border-radius:var(--radius)}
  .tablewrap table{width:100%;border-collapse:collapse;font-size:var(--fs-md)}
  .tablewrap th{text-align:left;font-weight:500;font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);padding:var(--sp-2) var(--sp-3);border-bottom:1px solid var(--hairline);white-space:nowrap}
  .tablewrap td{padding:var(--sp-2) var(--sp-3);border-bottom:1px solid var(--hairline);vertical-align:top;font-variant-numeric:tabular-nums}
  .tablewrap tr:last-child td{border-bottom:0}
  .pcard.sel{border-color:var(--ink);box-shadow:0 0 0 1px var(--ink)}
  .pcard-form{display:contents}
  .flabel{display:block;font-size:var(--fs-sm);font-weight:500;color:var(--ink);margin:0 0 var(--sp-1)}
  .field{display:flex;gap:var(--sp-2);background:var(--paper);border:1px solid var(--control);border-radius:var(--radius);padding:var(--sp-1) var(--sp-1) var(--sp-1) var(--sp-3h);margin-bottom:var(--sp-3)}
  .field:focus-within{border-color:var(--ink)}
  .field input{flex:1;min-height:32px;border:0;background:transparent;color:var(--ink);font-family:var(--font-body);font-size:var(--fs-lg);min-width:0}
  .field input::placeholder{text-transform:none;color:var(--faint)}
  .field:has(input[aria-invalid="true"]){border-color:var(--bad)}
  input.field{color:var(--ink);font-family:var(--font-body);font-size:var(--fs-md)}
  .gets{font-size:var(--fs-md);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-1)}.gets b{color:var(--ink);font-weight:500}
  .note{font-size:var(--fs-sm);line-height:1.5;color:var(--faint);margin-top:var(--sp-4)}.pcard .note a{white-space:nowrap;margin-right:var(--sp-3);display:inline-flex;align-items:center;min-height:24px}.note a{white-space:nowrap}
  .err{color:var(--bad);font-size:var(--fs-md);margin-top:var(--sp-2);min-height:18px}
  .trust{display:flex;gap:var(--sp-4h);flex-wrap:wrap;color:var(--muted);font-size:var(--fs-md);margin-top:var(--sp-4)}
  .trust span{display:inline-flex;gap:var(--sp-2);align-items:center;white-space:nowrap}
  .mon-offer{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--sp-3) var(--sp-4h);margin-top:var(--sp-4h);padding:var(--sp-3h) var(--sp-4h);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card)}
  .mon-offer p{flex:1 1 380px;margin:0;font-size:var(--fs-md);line-height:1.5;color:var(--muted);}
  .note-items{display:block;text-wrap:balance}.note-items>span{white-space:nowrap}${sepRowCss(".note-items", 8, { balance: true })}@media (max-width:600px){.note-items>span{display:block;white-space:normal;margin:0;padding-left:0}.note-items>span::before{content:none}.note-items>span>a.ml-tap{display:inline-flex;align-items:center;min-height:24px;padding-block:0;margin-block:0}}.mon-offer b{color:var(--ink);font-weight:600}.dot{width:5px;height:5px;border-radius:50%;background:var(--accent)}
  .report{background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-6) var(--sp-7);margin-top:var(--sp-5)}
  .report h1{font-weight:800;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.02em;margin:0 0 var(--sp-1);color:var(--ink)}.report h2{font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:var(--sp-6) 0 var(--sp-2);color:var(--ink)}.report h3{font-weight:600;font-size:var(--fs-lg);margin:var(--sp-4h) 0 var(--sp-1);color:var(--ink)}
  .report p{color:var(--muted);margin:0 0 var(--sp-3h);line-height:1.65}.report a{word-break:break-word;color:var(--accent)}
  .report ol,.report ul{color:var(--muted);line-height:1.6}
  .cite{font-family:var(--font-mono);font-size:var(--fs-xs);font-weight:500;color:var(--accent);vertical-align:super}
  @keyframes sp{to{transform:rotate(360deg)}}
  .spin{display:inline-block;width:16px;height:16px;border:2px solid var(--dash);border-top-color:var(--ink);border-radius:50%;animation:sp var(--dur-spin) linear infinite;vertical-align:-3px;margin-right:var(--sp-2)}
  .status{background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-7) var(--sp-6);text-align:center;margin-top:var(--sp-5)}
  .status h1{font-weight:800;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0 0 var(--sp-2);color:var(--ink)}.status h2{font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0 0 var(--sp-2);color:var(--ink)}.status p{color:var(--muted);max-width:460px;margin:0 auto var(--sp-2);line-height:1.55}
  .report-actions{display:flex;gap:var(--sp-2);align-items:center;margin:var(--sp-5) 0 var(--sp-1);flex-wrap:wrap}
  /* The actions fill their rows at every width, so a row of one is a full-width action, never one left stranded. */
  .report-actions>*{flex:1 1 auto;justify-content:center}
  .dl-csv>span{white-space:nowrap}
  @media (max-width:600px){.report h1{font-size:var(--fs-2xl)}.dl-csv:has(>.dl-verb){display:inline-flex}.dl-csv:not(:has(>.dl-verb)){display:inline-flex;flex-direction:column;align-items:flex-start;text-align:left}.dl-csv>.dl-verb{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}.report{padding:var(--sp-5) var(--sp-4h)}.report ol,.report ul{padding-left:var(--sp-5)}}
  .keep-hint{color:var(--muted);font-size:var(--fs-sm);margin-top:var(--sp-2);line-height:1.5}
${PAGE_HEAD_CSS}
  /* The document's own title prints in its letterhead; on a page with a page head it is shown only on paper. */
  .rpt-title-print{display:none}
  .keep-hint ul{margin:var(--sp-1) 0 0;padding-left:var(--sp-4h)}
  .rpt-head{border-bottom:1px solid var(--ink);padding-bottom:var(--sp-4h);margin-bottom:var(--sp-5)}
  .rpt-brand{display:flex;align-items:baseline;gap:var(--sp-2);font-family:var(--font-mono);margin-bottom:var(--sp-3h)}
  .rpt-brand .n{font-weight:500;color:var(--ink);font-size:var(--fs-base)}.rpt-brand .s{font-size:var(--fs-2xs);letter-spacing:.16em;text-transform:uppercase;color:var(--faint)}
  .rpt-title{font-weight:500;font-size:var(--fs-3xl);letter-spacing:-.03em;line-height:1.08;margin:0;color:var(--ink);text-wrap:balance}
  .rpt-rest{margin-top:var(--sp-5);border-top:1px solid var(--hairline)}
  /* The disclosure mark sits in the summary's own padding, so the label's two words per line
     balance in the width it really has (a list-item marker takes room the box does not show). */
  .rpt-rest>summary{cursor:pointer;padding:var(--sp-3) 0 var(--sp-3) 1.25em;min-height:44px;font-weight:600;color:var(--accent);list-style:none;position:relative}
  .rpt-rest>summary::-webkit-details-marker{display:none}
  .rpt-rest>summary::before{content:"\\25B8";position:absolute;left:0;transition:transform var(--dur-fast) ease}.rpt-rest[open]>summary::before{transform:rotate(90deg)}
  .cite-run{white-space:nowrap}
  @media (max-width:600px){.cite-run{white-space:normal}.cite-gap::after{content:"\\200b"}}
  .report .rpt-note{font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin:var(--sp-3) 0 0;max-width:var(--measure)}.report .rpt-note+.rpt-note{margin-top:var(--sp-1)}
  .rpt-meta{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin-top:var(--sp-2);display:flex;flex-wrap:wrap;row-gap:var(--sp-0h)}.rpt-meta>span{white-space:nowrap}${sepRowCss(".rpt-meta", 8)}
  .upsell{border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);padding:var(--sp-5) var(--sp-5);margin-top:var(--sp-5);box-shadow:inset 0 1px 0 var(--card-inset)}
  .upsell .k{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.14em;text-transform:uppercase;color:var(--faint);margin-bottom:var(--sp-2)}
  .upsell h3{font-weight:600;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0;color:var(--ink)}
  .upsell p{color:var(--muted);font-size:var(--fs-base);line-height:1.5;margin:var(--sp-2) 0 var(--sp-4);font-weight:300}
  .upsell .row{display:flex;gap:var(--sp-2);align-items:center;flex-wrap:wrap}
  /* design-tokens: literal-start (print: paper is always white, whatever the screen theme) */
  @media print{
    @page{margin:18mm 16mm}
    nav,footer,.no-print,.ml-mobile-menu{display:none!important}
    html,body{background:#fff;color:#111315}
    .wrap{max-width:100%;padding:0}
    .report{border:0;padding:0;margin:0;background:#fff;box-shadow:none}
    .rpt-head{border-bottom-color:#111315;margin-bottom:22px}
    .rpt-brand .n{color:#111315}.rpt-brand .s,.rpt-meta{color:#626970}
    .rpt-title,.report h1,.report h2,.report h3{color:#111315}
    .rpt-title-print{display:block}
    .page-head{display:none}
    .report p,.report ol,.report ul,.report .rpt-note{color:#3A3F45}
    .cite{color:#0F5E43}
    .report a{color:#0F5E43;text-decoration:none}
    h1,h2,h3,.rpt-head{break-after:avoid;page-break-after:avoid}
    p,li{orphans:3;widows:3}
  }
  /* design-tokens: literal-end */
`;

// The cheapest monitor, read from the product table (never typed).
function monitorPriceLabel() {
  const cents = Object.values(MONITOR_PRODUCTS || {}).map((m) => Number(m?.price)).filter((n) => Number.isFinite(n) && n > 0);
  if (!cents.length) return "Monthly";
  const lo = minOf(cents);
  return `${lo % 100 === 0 ? `$${lo / 100}` : `$${(lo / 100).toFixed(2)}`} a month`;
}

/** A card's form with no way to buy it: what the report holds, and that it is
 *  not on sale here. For a server with no card checkout or no model key. */
export function withoutBuyForms(html, note = NOT_ON_SALE_HERE) {
  return html.split('<form class="pcard-form"').map((part, i) => {
    if (i === 0) return part;
    const end = part.indexOf("</form>");
    const gets = part.indexOf('<div class="gets">');
    const kept = gets >= 0 && gets < end ? part.slice(gets, part.indexOf("</div>", gets) + 6) : "";
    return `${kept}<p class="note" data-not-on-sale style="margin-top:var(--sp-3);"><b>${esc(note)}</b></p>${part.slice(end + 7)}`;
  }).join("");
}
/** The refund line a card page shows: the hosted service's promise, or on a
 *  copy what the software does and the operator's own terms. */
export function reportRefundTrust(who = operatorIdentity()) {
  if (who.hosted) return "Auto-refunded if a report fails";
  return `The software refunds the card if a report fails${who.refundUrl ? ` (<a href="${esc(who.refundUrl)}" rel="noopener" style="color:inherit;">the operator's refund terms</a>)` : ""}`;
}

export function humanReportsPage(baseUrl, { onSale = cardReportsOnSale() } = {}) {
  // DERIVED, never typed: this string is the meta + og description, i.e. what
  // Google and every link preview show. It said "$1 or $2 by card and $0.20 to
  // $1.10" for a full day after the 2026-08-23 repricing, because prices moved
  // in three places and the prose that quotes them was not one of them.
  const cardCents = Object.values(HUMAN_PRODUCTS).map((p) => p.price).filter((n) => Number.isFinite(n));
  const cardLo = minOf(cardCents) / 100, cardHi = maxOf(cardCents) / 100;
  const agent = Object.values(HUMAN_PRODUCTS).map((p) => priceUsdFor(p.slug)).filter((n) => Number.isFinite(n));
  const agentLo = minOf(agent).toFixed(2), agentHi = maxOf(agent).toFixed(2);
  const R = HUMAN_PRODUCTS;
    // Price on the BUTTON, from the product table. A card with a single tier had
  // no price anywhere until the Stripe page, which is the worst place to learn
  // one. `data-price` also lets the tier buttons update it without a reload.
  const usd = (cents) => (cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`);
  const buyBtn = (kind, key, label) => `<button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;margin-top:var(--sp-3)" data-buy="${esc(kind)}" data-price-for="${esc(kind)}">${esc(label)} <span class="bprice">${usd(R[key].price)}</span></button>`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Reports", "/reports"]]);
  const body = `
<div class="wrap ml-col">
  ${crumbs.nav}
  <div id="checkout-note" hidden class="note" style="margin:0 0 var(--sp-4h);padding:var(--sp-3) var(--sp-4);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);">
    Checkout canceled, the card was not charged. Pick a report below whenever you are ready. Every price is on its button.
  </div>
  <section class="hero">
    <div class="eyebrow eyebrow-tags"><span>one price per report</span></div>
    <h1 class="ml-h1-display">Cited reports</h1>
    <p class="lede"><span class="lede-a">Research, company due diligence, 13F breakdowns and domain audits from live data, cited to their sources.</span> <span class="lede-b">Ready in ${REPORT_TURNAROUND}. <b>${onSale ? "Pay once by card, nothing recurring." : `${NOT_ON_SALE_HERE} An agent can still pay per call for the ones this server can run.`}</b></span></p>
    <div class="trust">${onSale ? `<span><span class="dot"></span> ${reportRefundTrust()}</span><span><span class="dot"></span> Secure card checkout</span>` : ""}<span><span class="dot"></span> PDF and data tables</span></div>
    <p class="note" id="model-note" style="margin-top:var(--sp-3);max-width:none;">${esc(REPORT_MODEL_NOTE)}</p>
    ${monitorSalesEnabled() ? `<div class="mon-offer"><p><b>Need it again when something changes?</b> A monitor watches one target and re-runs the report when the facts move. ${esc(monitorPriceLabel())}, cancel anytime.</p><a class="btn btn-secondary btn-sm" href="/monitors">See monitors →</a></div>` : ""}
    <div class="samples-strip" style="margin-top:var(--sp-4h);padding:var(--sp-3h) var(--sp-4);border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
    <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.08em;text-transform:uppercase;color:var(--faint);margin-bottom:var(--sp-2);">read a real one first</div>
    <ul class="samples-list">${Object.values(SAMPLES).map((x) => `<li><a href="/reports/sample/${esc(x.product)}" title="${esc(`${x.label}: ${x.input}`)}"><b>${esc(x.label)}:</b> ${esc(shortInput(x.input))}</a></li>`).join("")}</ul>
  </div>
</section>
  <section>
    <h2 class="sr-section">Every report you can buy</h2>
    <p class="note" style="margin:0 0 var(--sp-4);">Card prices include payment processing. An agent paying per call over x402 or MPP pays the tool's own price instead. Both buy the same report.</p>
    ${NO_SCRIPT_CHECKOUT}
    <div class="products ml-grid ml-grid-2">
      <div class="pcard ml-card receipt" data-kind="research">
        <div class="k">Deep research</div>
        <h3>Ask a hard question</h3>
        <p>Multiple live web searches, ranked sources, a cited report on whatever you ask.</p>
        <form class="pcard-form" data-kind="research" novalidate>${cardField("research", "Your question", "e.g. How do agents pay for APIs?")}
        <div class="gets"><b>What you get:</b> a cited answer and the ranked sources with links, delivered in ${REPORT_TURNAROUND}.</div>
        ${cardError("research")}
        ${buyBtn("research", "research", "Get report")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("research")}<a href="/tools/research" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      <div class="pcard ml-card receipt" data-kind="dossier">
        <div class="k">Due-diligence dossier</div>
        <h3>Everything on a public company</h3>
        <p>SEC filings, insider filings, financials and red flags, each one cited to the filing it came from.</p>
        <form class="pcard-form" data-kind="dossier" novalidate>${cardField("dossier", "US ticker", "e.g. AAPL", { upper: true })}
        <div class="gets"><b>What you get:</b> business, financials, filings, insider activity and red flags, every figure cited to the filing, plus the financial tables.</div>
        ${cardError("dossier")}
        ${buyBtn("dossier", "dossier", "Get dossier")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("dossier")}<a href="/tools/dossier" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      <div class="pcard ml-card receipt" data-kind="filing">
        <div class="k">SEC filing report</div>
        <h3>What did they just file</h3>
        <p>The company's newest SEC filings, with the document itself read and explained, cited to the filing.</p>
        <form class="pcard-form" data-kind="filing" novalidate>${cardField("filing", "US ticker", "e.g. AAPL", { upper: true })}
        <div class="gets"><b>What you get:</b> the newest 10-K, 10-Q or 8-K read for you: what changed, what the numbers say, what the notes disclose, cited to the document.</div>
        ${cardError("filing")}
        ${buyBtn("filing", "filing-report", "Get the report")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("filing-report")}<a href="/tools/filing-report" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      <div class="pcard ml-card receipt" data-kind="ticker">
        <div class="k">Ticker pack</div>
        <h3>One ticker, the whole picture</h3>
        <p>Company dossier, recent SEC filings, insider buying and selling, and its 5%+ holders from Schedule 13D/13G, in one cited report.</p>
        <form class="pcard-form" data-kind="ticker" novalidate>${cardField("ticker", "US ticker", "e.g. AAPL", { upper: true })}
        <div class="gets"><b>What you get:</b> the dossier, the insider-flow report and the 5%+ holders (Schedule 13D/13G) in one bundle.</div>
        ${cardError("ticker")}
        ${buyBtn("ticker", "ticker-pack", "Get the pack")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("ticker-pack")}<a href="/tools/ticker-pack" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
${R["token-brief"] ? `
      <div class="pcard ml-card receipt" data-kind="token">
        <div class="k">Token due diligence</div>
        <h3>Solana token on-chain facts</h3>
        <p>Mint and freeze authority, LP lock, holder concentration, liquidity and each named fact found, each cited from on-chain sources.</p>
        <form class="pcard-form" data-kind="token" novalidate>${cardField("token", "Solana mint address", "")}
        <div class="gets"><b>What you get:</b> on-chain facts, not a rating: authorities, liquidity, holder concentration, trading flow and each named fact found, cited on-chain. Not investment advice.</div>
        ${cardError("token")}
        ${buyBtn("token", "token-brief", "Get the brief")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("token-brief")}<a href="/tools/token-brief" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
` : ""}      <div class="pcard ml-card receipt" data-kind="fund">
        <div class="k">Fund tracker</div>
        <h3>A fund's 13F holdings</h3>
        <p>What a fund holds, and what it bought, added, trimmed and exited last quarter, from SEC 13F filings, cited.</p>
        <form class="pcard-form" data-kind="fund" novalidate>${cardField("fund", "Fund", "e.g. Berkshire Hathaway")}
        <div class="gets"><b>What you get:</b> the top holdings, what the fund bought, added, trimmed and exited last quarter, with the full 13F table to download.</div>
        ${cardError("fund")}
        ${buyBtn("fund", "fund-report", "Get report")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("fund-report")}<a href="/tools/fund-report" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      <div class="pcard ml-card receipt" data-kind="insider">
        <div class="k">Insider flow</div>
        <h3>Who's buying, who's selling</h3>
        <p>The newest Form 4 filings against a company (up to ${INSIDER_MAX_FILINGS}, last ${INSIDER_DEFAULT_DAYS} days) with the actual transactions parsed: open-market buys and sales by insider, awards and exercises set apart, a grounded signal read. SEC EDGAR, cited.</p>
        <form class="pcard-form" data-kind="insider" novalidate>${cardField("insider", "US ticker", "e.g. AAPL", { upper: true })}
        <div class="gets"><b>What you get:</b> each Form 4 read parsed: who bought and sold on the open market, awards and exercises set apart, a net-flow read, the transactions table.</div>
        ${cardError("insider")}
        ${buyBtn("insider", "insider-report", "Get report")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("insider-report")}<a href="/tools/insider-report" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      <div class="pcard ml-card receipt" data-kind="market">
        <div class="k">Market / competitor brief</div>
        <h3>Who's in the market, and how they differ</h3>
        <p>Market at a glance, the key players and pricing, recent moves, differentiation, risks and a bottom line. Live web research with citations, nothing from memory.</p>
        <form class="pcard-form" data-kind="market" novalidate>${cardField("market", "Market, category or company", "e.g. AI agent payment rails")}
        <div class="gets"><b>What you get:</b> the market, the key players and their pricing, recent moves, differentiation and risks, cited to live sources.</div>
        ${cardError("market")}
        ${buyBtn("market", "market-brief", "Get brief")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("market-brief")}<a href="/tools/market-brief" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      <div class="pcard ml-card receipt" data-kind="linkedin">
        <div class="k">Professional article</div>
        <h3>A publish-ready article, with images</h3>
        <p>Grounded research with cited sources, three headline options, a hook-first body with facts linked to their sources, key takeaways, a companion post with hashtags, and generated images in the sizes LinkedIn uses: cover 1920x1080, link-share 1200x627, feed square and portrait. Formatted for posting on LinkedIn; not affiliated with LinkedIn.</p>
        <form class="pcard-form" data-kind="linkedin" novalidate>${cardField("linkedin", "Topic", "e.g. agent payments")}
        <div class="gets"><b>What you get:</b> the article, three headline options, key takeaways, a companion post and cover plus inline images cut to the sizes LinkedIn uses.</div>
        ${cardError("linkedin")}
        ${buyBtn("linkedin", "linkedin-article", "Get the article")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("linkedin-article")}<a href="/tools/linkedin-article" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      <div class="pcard ml-card receipt" data-kind="recall">
        <div class="k">FDA recall report</div>
        <h3>Is it recalled?</h3>
        <p>The newest FDA drug, food and device recall records for a product, brand or ingredient (up to ${RECALL_PER_FEED} per feed): firm, class, reason, status, distribution. Organized and explained, cited to the FDA feeds.</p>
        <form class="pcard-form" data-kind="recall" novalidate>${cardField("recall", "Drug, food, brand or device", "e.g. losartan")}
        <div class="gets"><b>What you get:</b> the newest recall records for the product with firm, class, reason, status and distribution, explained, with the FDA rows to download.</div>
        ${cardError("recall")}
        ${buyBtn("recall", "recall-report", "Get report")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("recall-report")}<a href="/tools/recall-report" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
      ${R["contractor-report"] ? `<div class="pcard ml-card receipt" data-kind="contractor">
        <div class="k">Federal contractor report</div>
        <h3>Who pays this contractor?</h3>
        <p>US federal awards for a company name or UEI: contract obligations by fiscal year, the awarding agencies and the ${CONTRACTOR_TOP_AWARDS} largest contract awards. Written by a language model from USAspending.gov records and cited to them. ${NOT_AFFILIATED}</p>
        <form class="pcard-form" data-kind="contractor" novalidate>${cardField("contractor", "Company name or UEI", "e.g. Lockheed Martin")}
        <div class="gets"><b>What you get:</b> totals by year and agency, the largest awards and sub-award records with links to each record, and the rows to download. A name can match more than one organization; a UEI is exact. Exclusion records are not included.</div>
        ${cardError("contractor")}
        ${buyBtn("contractor", "contractor-report", "Get report")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("contractor-report")}<a href="/tools/contractor-report" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>` : ""}
      <div class="pcard ml-card receipt" data-kind="domain">
        <div class="k">Domain audit</div>
        <h3>Is your domain secure?</h3>
        <p>SPF, DMARC, DKIM, TLS and security headers, one graded report with the exact fixes. Why your mail hits spam, answered.</p>
        <form class="pcard-form" data-kind="domain" novalidate>${cardField("domain", "Domain", "e.g. example.com")}
        <div class="gets"><b>What you get:</b> a letter grade, SPF, DMARC, DKIM, MX, TLS, security headers and the www twin checked live, and a numbered fix list you can act on today.</div>
        ${cardError("domain")}
        ${buyBtn("domain", "domain-audit", "Get audit")}</form>
        <div class="note" style="margin-top:var(--sp-2);">${sampleLink("domain-audit")}<a href="/tools/domain-audit" style="color:var(--muted);">Sample output + API docs →</a></div>
      </div>
    </div>
    <p class="note note-items"><span>One-time card charge</span><span>no subscription, no auto-renew</span><span>agents buy the same reports over x402 or MPP in USDC</span>${monitorSalesEnabled() ? '<span><a href="/monitors" style="color:var(--ink);">Monitors</a> re-run one on change</span>' : ""}</p>
    <p class="note" style="max-width:none;">Deciding what to build or sell to agents? The <a href="/tools/demand-radar" style="color:var(--ink);">agent demand report</a> shows what AI agents asked this server for and did not find, by topic. It is paid per run, and its page has the price.</p>
    <p class="note">Free SEC filing pages, no card needed:</p>
    <p class="note note-items" style="margin-top:var(--sp-1);"><span><a class="ml-tap" href="/reports/insider" style="color:var(--ink);">insider filings by ticker</a></span><span><a class="ml-tap" href="/reports/fund" style="color:var(--ink);">13F holdings by fund</a></span><span><a class="ml-tap" href="/reports/dossier" style="color:var(--ink);">company profiles by ticker</a></span></p>
  </section>
</div>
${ledgerFooterCompact()}
<script src="/js/reports.js"></script>`;
  return ledgerShell({
    title: "Agent402 Reports: research, 13F, insider flow, audits",
    description: `Cited reports, ${onSale ? `$${cardLo} to $${cardHi} by card or ` : ""} $${agentLo} to $${agentHi} per call for an agent: deep research, company dossiers, fund 13F, insider flow and more.`,
    canonical: `${baseUrl}/reports`, baseUrl, activePath: "/reports", extraCss: REPORTS_CSS, body: onSale ? body : withoutBuyForms(body),
    jsonLd: [crumbs.ld, { "@context": "https://schema.org", "@type": "ItemList", "@id": `${baseUrl}/reports#products`, name: "Agent402 reports", itemListElement: Object.entries(R).map(([key, p], i) => ({ "@type": "ListItem", position: i + 1, item: { "@type": "Product", name: p.label, image: `${baseUrl}/tools/${p.slug}/card.png`, url: `${baseUrl}/reports`, brand: { "@type": "Brand", name: brandName() }, offers: { "@type": "Offer", price: (p.price / 100).toFixed(2), priceCurrency: "USD", availability: `https://schema.org/${onSale ? "InStock" : "OutOfStock"}`, url: `${baseUrl}/reports`, seller: sellerOrgLd(baseUrl) } } })) }],
  });
}

// Delivery page: polls /api/r/:id (or `api`) and renders the report client-side,
// or, given the finished `record` (a sample), serves it already drawn by the
// viewer's own markup function; the script then only wires its buttons.
const sampleLink = (slug) => { const p = sampleLinkFor(slug); return p ? `<a href="${esc(p)}" style="margin-right:var(--sp-2);">See a real sample →</a>` : ""; };

// #app reserves a viewport of height while the report loads client-side, so
// the blocks below it (alert form, note, footer) do not jump when it lands.
export function reportDeliveryPage(sessionId, { api = "/api/r/", waitCopy = `Reports take ${REPORT_TURNAROUND}. Keep this page open, it appears here automatically.`, baseUrl = "https://agent402.tools", robots = "noindex, nofollow", title = "Your report - Agent402", description = "Your Agent402 report.", canonical = `${baseUrl}/reports`, note = "Your report is yours to keep - bookmark this page or use the link we emailed you.", jsonLd, extraHtml = "", extraScripts = "", record = null, crumbs = null } = {}) {
  const monitors = monitorMapJson();
  const drawn = record && record.status === "done"
    ? reportDoneHtml(record, { modelNote: REPORT_MODEL_NOTE, codeKinds: CODE_WRITTEN_REPORT_KINDS, monitors: JSON.parse(monitors), origin: baseUrl })
    : null;
  const body = `
<div class="wrap ml-col" style="padding-top:var(--head-top);">
  ${jsonLd ? breadcrumbNavFromLd(baseUrl, jsonLd) : crumbs ? breadcrumbNav(crumbs) : ""}
  <div id="app" data-session="${esc(sessionId)}" data-api="${esc(api)}" data-monitors="${esc(monitors)}" data-model-note="${esc(REPORT_MODEL_NOTE)}" data-code-kinds="${esc(CODE_WRITTEN_REPORT_KINDS.join(","))}"${drawn ? ` data-rendered="1">${drawn}</div>` : `><div class="status">${/^index/.test(robots) ? `<h1>${esc(title)}</h1><p><span class="spin"></span>${esc(waitCopy)}</p>` : `<h2><span class="spin"></span>Preparing your report…</h2><p>${esc(waitCopy)}</p>`}<p id="rv-elapsed" style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);"></p></div></div>`}
  ${extraHtml}
  ${note ? `<p class="note no-print">${esc(note)}</p>` : ""}
</div>
${ledgerFooterCompact()}
<script src="/js/report-view.js"></script>${extraScripts}`;
  return ledgerShell({
    title, description, canonical, baseUrl, activePath: "/reports", extraCss: REPORTS_CSS, body, robots, ...(jsonLd ? { jsonLd } : {}),
  });
}
