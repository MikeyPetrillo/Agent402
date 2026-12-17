// /tempo: paying this server's tools in stablecoins on Tempo over MPP, for a
// Tempo holder or an agent builder paying there. The buyer page beside the
// x402 chain pages and /lightning.
//
// The page reads the rail's switch: while the MPP `tempo` method is off
// (mppMethodsSummary().tempo is null), tempoPage() returns null and the route
// answers as any unknown path, and the sitemap, /llms.txt and /start leave
// it out. Nothing is typed that the rail decides: the currencies and the
// routes it is withheld on are the live summary's (src/mpp-offers.js), the
// first-call routes and their prices are the catalog's (src/mpp-flagship.js),
// the session line is the live session offer's (src/mpp-sessions.js), and
// the owed-refund review days are the shared constant (src/settle-first-copy.js).
// A Tempo charge is never settled first, so the settle-first sentence is not here.
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB, codeBlock } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { mppMethodsSummary } from "./mpp-offers.js";
import { mppFlagshipRows, mppFlagshipSnippet, MPP_FLAGSHIP_SNIPPET_SLUG } from "./mpp-flagship.js";
import { mppSessionOfferPublic, mppSessionsConfigured, MPP_SESSIONS_GUIDE_SLUG } from "./mpp-sessions.js";
import { OWED_REFUND_REVIEW_DAYS, SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { SUCCESS_ANSWER } from "./chargeable-answer.js";

export const TEMPO_PAGE_PATH = "/tempo";
export const TEMPO_PAGE_TITLE = "Pay over Tempo";
/** Served while the MPP `tempo` method is on (the same read the 402 makes). */
export const tempoPageOffered = () => !!mppMethodsSummary().tempo;

const A = 'style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);"';
const P = (html) => `<p class="ml-measure" style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-3h);">${html}</p>`;
const H2 = (id, t) => `<h2 id="${esc(id)}" style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-3h);color:var(--ink);">${esc(t)}</h2>`;
const code = (t) => `<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);color:var(--ink);">${esc(t)}</code>`;
const section = (inner) => `<section style="margin:0 0 var(--sp-8);">${inner}</section>`;
const listOr = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} or ${xs[1]}` : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
const listAnd = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} and ${xs[1]}` : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** The /tempo page, or null while the MPP `tempo` method is off. */
export function tempoPage(baseUrl, catalog = {}) {
  const tempo = mppMethodsSummary().tempo;
  if (!tempo) return null;
  const coins = listOr(tempo.currencies.map((c) => c.label));
  const canonical = `${baseUrl}${TEMPO_PAGE_PATH}`;
  const description = `Pay Agent402's tools in ${coins} on Tempo over MPP: the 402 carries a tempo challenge, your client signs it, and the payment settles on Tempo.`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Tempo", TEMPO_PAGE_PATH]]);

  const rows = mppFlagshipRows(catalog);
  const snipRow = rows.find((r) => r.slug === MPP_FLAGSHIP_SNIPPET_SLUG) || rows[0] || null;
  const snippet = snipRow ? mppFlagshipSnippet(snipRow, baseUrl, snipRow.slug === "crypto-price" ? "?coins=BTC,ETH&currency=usd" : "") : null;
  const firstRoutes = rows.slice(0, 6).map((r) => `<li style="margin:0 0 var(--sp-1);">${code(`${r.method} ${r.path}`)}, <span data-tempo-price>${esc(r.price)}</span>: ${esc(r.name)}</li>`).join("");
  const session = mppSessionOfferPublic();

  const body = `
<div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  ${crumbs.nav}
  <h1 class="ml-h1-display">${esc(TEMPO_PAGE_TITLE)}</h1>
  <p class="ml-measure" style="color:var(--ink);font-size:var(--fs-lg);line-height:1.55;margin:0 0 var(--sp-7);">Our tools take ${esc(coins)} on Tempo over MPP: the 402 carries a ${code("tempo")} challenge, your client signs it from your own key, and the payment settles on Tempo, with no signup.</p>

  ${section(`${H2("what", "What it pays for")}
    ${P(`Every paid tool takes it except on ${esc(listAnd(tempo.withheldOn.map((w) => w.replace(/ routes$/, ""))))} routes, which take another way to pay on the same 402. The 402 normally lists ${code("tempo")} first; a client pays with the first method it holds.`)}
    ${rows.length ? `${P(`A first call for a new client: ${rows.length} fast, low-priced routes that offer the ${code("tempo")} challenge, marked ${code("x-mpp-flagship")} in ${`<a href="/openapi.json" ${A}>/openapi.json</a>`}. The first few:`)}
    <ul class="ml-measure" style="margin:0 0 var(--sp-3h);padding-left:var(--sp-5);color:var(--muted);font-size:var(--fs-base);line-height:1.6;">${firstRoutes}</ul>` : ""}`)}

  ${section(`${H2("pay", "How to pay")}
    ${P(`The ${code("mppx")} client reads the challenge, signs it with a key that holds the stablecoin on Tempo and sends the request again with ${code("Authorization: Payment")}. A settled answer carries ${code("Payment-Receipt")}, whose ${code("reference")} is the Tempo transaction.`)}
    ${snippet ? codeBlock(snippet, { label: `mppx: ${snipRow.method} ${snipRow.path}`, name: "the mppx client" }) : ""}`)}

  ${section(`${H2("failed", "When a call fails")}
    ${P(`A Tempo charge is broadcast only after the tool answers below 400; on a 4xx or 5xx answer nothing is broadcast. ${SETTLE_FIRST_SENTENCE} A Tempo push payment is a transfer your client already sent: it is finalized before the tool runs, and if the answer then fails or does not reach you, the amount is booked as owed to your wallet in the refund ledger. An owed refund is reviewed within ${OWED_REFUND_REVIEW_DAYS} days.`)}`)}

  ${session ? section(`${H2("many", "Many calls")}
    ${P(`An MPP session takes one deposit in ${esc(listOr(session.currencies))} on Tempo into a payment channel; each later call sends a signed voucher, counted only on ${SUCCESS_ANSWER}. ${mppSessionsConfigured() ? `<a href="/guides/${MPP_SESSIONS_GUIDE_SLUG}" ${A}>How MPP sessions work</a>.` : ""}`)}`) : ""}

  ${section(`${H2("more", "More")}
    <ul class="ml-measure" style="margin:0;padding-left:var(--sp-5);color:var(--muted);font-size:var(--fs-base);line-height:1.8;">
      <li><a href="/how-to-pay#mpp" ${A}>How to pay, every rail</a></li>
      <li><a href="/what-is-mpp" ${A}>MPP on Agent402</a></li>
      <li><a href="/mpp-marketplace" ${A}>Other MPP sellers</a></li>
      <li><a href="/start" ${A}>Start here</a></li>
    </ul>`)}
</div>
${ledgerFooterCompact()}`;
  const jsonLd = [crumbs.ld, { "@type": "WebPage", "@id": canonical, name: TEMPO_PAGE_TITLE, description, publisher: siteOrgRef(baseUrl) }];
  return ledgerShell({ title: `${TEMPO_PAGE_TITLE} - Agent402`, description, canonical, baseUrl, activePath: TEMPO_PAGE_PATH, jsonLd, body });
}
