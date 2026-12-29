// Served pages for prepaid card credits: /credits (buy a pack, how to use the
// key) and /credits/thanks (claims the key ONCE and shows it). Shared ledger
// shell + REPORTS_CSS; external JS (site CSP drops inline script).
import { brandName } from "./own-copy.js";
import { isHostedService, operatorIdentity } from "./operator-identity.js";
import { sellerOrgLd } from "./site-org.js";
import { STYLE_OPEN } from "./style-hash.js";
import { sellablePacks } from "./credits.js";
import { coverageJobs, packCoverage, coverageSentence, PACES, DEFAULT_PACE, LAST_AT_LEAST_DAYS, readPick, recommendPack, recommendParts } from "./credits-coverage.js";
import { creditsNotReadyHere, creditsBalanceMaxCents, creditsConnectorOn, CREDITS_CONNECTOR_PATH, CREDITS_INACTIVE_SENTENCE, PROMO_REFUND_SENTENCE, creditsPersonalUsOn, creditsUsePhrase, personalUseNote, creditsPromoCodesOn, PROMO_CODE_NOTE, creditsPayPhrase, creditsPayPlain, creditsCryptoOn, CREDITS_OTHER_METHODS } from "./credits-sales.js";
import { newsletterFormHtml, newsletterScript } from "./newsletter-form.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbNav, HOME_CRUMB } from "./ledger-chrome.js";
import { ACCOUNT_PATH } from "./credits-account.js";
// /refunds (src/help-pages.js REFUNDS_PATH; typed here so the two pages do not import each other).
const REFUNDS_PATH = "/refunds";
import { REPORTS_CSS } from "./human-reports-page.js";
import { cardReportsOnSale } from "./human-checkout.js";
import { startTemplate, START_CSS } from "./credits-start.js";
import { CREDITS_RUN_CSS, backToToolHtml, toolCameFrom } from "./credits-run.js";
import { connectorInstallLink, START_FREE_PLAN_NOTE, START_TEAM_NOTE } from "./start-page.js";
import { CLAUDE_NAME_NOTICE } from "./mark-notices.js";

/** What a buyer reads back from a checkout they left: on /credits and on the
 *  connector's sign-in page. The balance page's script carries the same words. */
export const CHECKOUT_CANCELED = "Checkout was canceled. Your card was not charged.";

// The how-it-works example is one real catalog route: its method, path, body
// and the balance after one call are read from the catalog entry, so the
// snippet cannot show a debit the route does not charge.
export function creditsExample(catalog = {}, slug = "whois", startUsd = 20) {
  const hit = Object.entries(catalog || {}).find(([, d]) => d?.slug === slug);
  if (!hit) return null;
  const [key, d] = hit;
  const [method, path] = String(d.route || key).split(" ");
  const price = Number(String(d.price ?? "").replace(/[^0-9.]/g, ""));
  if (!path || !Number.isFinite(price) || price <= 0) return null;
  const input = d.discovery?.input || {};
  const after = (Math.round((startUsd - price) * 1e6) / 1e6).toFixed(3);
  return { method, path, price, input, after };
}

/** What a Claude plan allows, and whose name it is. */
export const CLAUDE_PLAN_NOTE = `${START_FREE_PLAN_NOTE} ${START_TEAM_NOTE} ${CLAUDE_NAME_NOTICE}`;

/** The connector box, beside the packs: an app such as Claude signs in by email
 *  and pays from the balance, with no key to copy. Only while the connector is on. */
const connectorBox = (baseUrl) => {
  const url = `${baseUrl}${CREDITS_CONNECTOR_PATH}`;
  return `
  <section class="cr-claude" id="claude" aria-labelledby="claude-h">
    <div>
      <h2 id="claude-h">Using Claude?</h2>
      <p>Add Agent402, tap Connect and sign in with your email. You can buy credits right there, with no key to copy.</p>
      <p class="cr-small">Another app? <a href="/start">See the steps for your app</a>.</p>
      <p class="cr-small">${esc(START_FREE_PLAN_NOTE)}</p>
    </div>
    <a class="btn btn-primary" href="${esc(connectorInstallLink(url))}" rel="noopener">Add to Claude</a>
  </section>`;
};

/** The pack marked for a first purchase, while it is on sale. */
export const FIRST_PACK = "credits-5";

export const CREDITS_CSS = `
  .cr-answer{font-size:var(--fs-lg);line-height:1.5;color:var(--ink);font-weight:500;margin:0 0 var(--sp-3);max-width:var(--measure)}
  .cr-claude{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--sp-3h) var(--sp-5);padding:var(--sp-4h) var(--sp-5);margin:0 0 var(--sp-5);border:1px solid var(--accent);border-radius:var(--radius);background:var(--card)}
  .cr-claude>div{flex:1 1 320px;min-width:0}
  .cr-claude h2{font-weight:700;font-size:var(--fs-xl);margin:0 0 var(--sp-1);color:var(--ink)}
  .cr-claude p{margin:0;font-size:var(--fs-base);line-height:1.55;color:var(--ink);max-width:var(--measure)}
  .cr-claude .cr-small{margin-top:var(--sp-1);font-size:var(--fs-sm);color:var(--muted)}
  .cr-claude .btn{min-height:48px}
  .cr-addr{font-family:var(--font-mono);overflow-wrap:anywhere}
  .cr-first{font-size:var(--fs-xs);font-weight:600;color:var(--accent);white-space:nowrap}
  .cr-who{margin:0 0 var(--sp-3h);font-size:var(--fs-base);line-height:1.55;color:var(--ink);max-width:var(--measure)}
  .cr-pick-lead{margin:0 0 var(--sp-3h);color:var(--muted);font-size:var(--fs-base)}
  .cr-know,#developers{margin-top:var(--sp-6)}
  .cr-know h2,.cr-dev-h{font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0 0 var(--sp-3);color:var(--ink)}
  .cr-know ul{margin:0;padding-left:var(--sp-4h);color:var(--muted);font-size:var(--fs-md);line-height:1.6;max-width:var(--measure)}
  .cr-know li{margin:0 0 var(--sp-1)}
  .cr-pick{margin-top:var(--sp-6)}
  .cr-pick h2{font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-3);color:var(--ink)}
  .cr-pick fieldset{border:0;margin:0 0 var(--sp-3h);padding:0;min-width:0}
  .cr-pick legend{font-size:var(--fs-sm);font-weight:500;color:var(--ink);padding:0;margin:0 0 var(--sp-1)}
  .cr-opts{display:flex;flex-wrap:wrap;gap:var(--sp-1) var(--sp-4h)}
  .cr-opt{display:inline-flex;align-items:center;gap:var(--sp-2);min-height:24px;font-size:var(--fs-base);color:var(--muted);white-space:nowrap;cursor:pointer}
  .cr-opt input{width:18px;height:18px;margin:0;accent-color:var(--accent)}
  .cr-result{font-size:var(--fs-lg);line-height:1.5;color:var(--ink);margin:var(--sp-3h) 0 0;max-width:var(--measure)}
  .cr-result:empty{display:none}
  .cr-packs{list-style:none;margin:0;padding:0;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card)}
  .cr-pack{display:grid;grid-template-columns:150px minmax(0,1fr) auto;align-items:center;gap:var(--sp-1) var(--sp-4h);padding:var(--sp-3h) var(--sp-4h);border-top:1px solid var(--hairline)}
  .cr-pack:first-child{border-top:0}
  .cr-pack.sel{box-shadow:inset 3px 0 0 var(--accent);background:var(--card-zebra)}
  .cr-price{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--sp-2);white-space:nowrap}
  .cr-usd{font-family:var(--font-mono);font-size:var(--fs-2xl);color:var(--ink);letter-spacing:-.02em;font-variant-numeric:tabular-nums}
  .cr-label{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.14em;text-transform:uppercase;color:var(--faint)}
  .cr-cov{margin:0;font-size:var(--fs-md);line-height:1.5;color:var(--muted)}
  .cr-buy .btn{white-space:nowrap;min-height:44px}
  .cr-pack .err{grid-column:1/-1;margin:0;min-height:0}
  .cr-pack .err:empty{display:none}
  .cr-canceled{margin:var(--sp-4h) 0 0;padding:var(--sp-3) var(--sp-4);border:1px solid var(--hairline);border-left:3px solid var(--accent);border-radius:var(--radius);background:var(--card);color:var(--ink);font-size:var(--fs-base);line-height:1.5}
  .cr-check{font-size:var(--fs-base);line-height:1.5;color:var(--ink);margin:var(--sp-4h) 0 0}
  .cr-check a{overflow-wrap:anywhere}
  /* Rows wrap in even columns, so no row ends on one item alone. */
  @media (max-width:959px){.trust{display:grid;grid-template-columns:repeat(3,auto);justify-content:start;row-gap:var(--sp-1)}}
  @media (max-width:899px){.cr-opts{display:grid;grid-template-columns:repeat(3,auto);justify-content:start}}
  @media (max-width:519px){.cr-opts{grid-template-columns:repeat(2,auto)}.trust,.cr-opts.cr-pace{grid-template-columns:auto}}
  @media (max-width:359px){.cr-opts{grid-template-columns:auto}}
  @media (max-width:600px){.trust{gap:var(--sp-1) var(--sp-4)}.cr-claude{padding:var(--sp-4) var(--sp-4)}.cr-claude .btn{width:100%;justify-content:center}.cr-claude>div{flex-basis:100%}.cr-pack{grid-template-columns:minmax(0,1fr) auto;padding:var(--sp-3h)}.cr-cov{grid-column:1/-1;grid-row:2}}
`;

/** The ways to pay a pack's checkout, as far as the code knows them
 *  (creditsCheckoutMethodFields, src/credits-sales.js): the card, the
 *  stablecoin method while its switch is on, and whatever else the checkout
 *  offers the buyer; pay-later methods are excluded from every checkout. */
export const payMethodsLine = () => `At checkout you can use a card${creditsCryptoOn() ? ", crypto (USDC, a digital dollar; you do not need any)" : ""} or ${CREDITS_OTHER_METHODS}. Pay-later plans are not offered.`;

export function creditsPage(baseUrl, salesEnabled = false, catalog = {}, { connector = creditsConnectorOn(), query = {} } = {}) {
  const ex = creditsExample(catalog);
  const exCall = ex
    ? (ex.method === "GET"
      ? `curl -H "Authorization: Bearer a402_…" "${baseUrl}${ex.path}?${new URLSearchParams(ex.input)}"`
      : `curl -X ${ex.method} -H "Authorization: Bearer a402_…" -H "content-type: application/json" \\\n  -d '${JSON.stringify(ex.input)}' ${baseUrl}${ex.path}`)
    : "";
  // Sales are off by default (see the gate in server.js): selling a prepaid
  // balance means holding a prepayment against future service. When off,
  // the page must not advertise a purchase it will refuse - a buy button that
  // 503s is its own deceptive-practice problem - so it states the position and
  // points at the two ways to pay that are open.
  const packs = sellablePacks();
  const packList = Object.entries(packs).map(([id, p]) => ({ id, label: p.label, usd: p.cents / 100, cents: p.cents }));
  // The picker (no script: a GET form whose answer is drawn here; with
  // script, assets/js/credits.js answers as the boxes change).
  const pick = readPick(query);
  const cameFrom = toolCameFrom(query.tool, catalog);
  const rec = salesEnabled && pick.asked ? recommendPack(catalog, packList, { jobs: pick.jobs, pace: pick.pace || DEFAULT_PACE }) : null;
  const recParts = recommendParts(rec);
  const row = (k) => {
    const cov = coverageSentence(packCoverage(catalog, k.usd));
    const on = rec?.pack === k.id;
    return `
      <li class="cr-pack${on ? " sel" : ""}" id="pack-${esc(k.id)}" data-pack="${esc(k.id)}">
        <div class="cr-price"><span class="cr-usd">$${k.usd}</span><span class="cr-label">${esc(k.label)}</span>${k.id === FIRST_PACK ? '<span class="cr-first">Good first pack</span>' : ""}</div>
        <p class="cr-cov">${cov ? esc(cov.charAt(0).toUpperCase() + cov.slice(1)) : ""}</p>
        <div class="cr-buy"><button class="btn ${on ? "btn-primary" : "btn-secondary"} btn-sm" type="button" data-pack-buy="${esc(k.id)}" aria-describedby="err-${esc(k.id)}">Buy $${k.usd}</button></div>
        <div class="err" id="err-${esc(k.id)}" aria-live="polite"></div>
      </li>`;
  };
  const cards = packList.length ? `<ul class="cr-packs" aria-label="Packs">${packList.map(row).join("")}</ul>` : "";
  const jobs = coverageJobs(catalog);
  const picker = salesEnabled && jobs.length && packList.length ? `
  <section class="cr-pick" id="pick" aria-labelledby="pick-h">
    <h2 id="pick-h">Not sure which pack?</h2>
    <p class="cr-pick-lead">Pick what you want done and how often.</p>
    <form method="get" action="/credits#pick" id="pick-form" data-jobs="${esc(JSON.stringify(jobs.map((j) => ({ id: j.id, priceUsd: j.priceUsd }))))}" data-packs="${esc(JSON.stringify(packList.map((k) => ({ id: k.id, label: k.label, usd: k.usd }))))}" data-paces="${esc(JSON.stringify(PACES.map((x) => ({ id: x.id, perDay: x.perDay }))))}" data-days="${LAST_AT_LEAST_DAYS}">
${cameFrom ? `      <input type="hidden" name="tool" value="${esc(cameFrom.slug)}">
` : ""}      <fieldset><legend>Jobs</legend>
        <div class="cr-opts">${jobs.map((j) => `<label class="cr-opt"><input type="checkbox" name="jobs" value="${esc(j.id)}"${pick.jobs.includes(j.id) ? " checked" : ""}> ${esc(j.label)}</label>`).join("")}</div>
      </fieldset>
      <fieldset><legend>Pace</legend>
        <div class="cr-opts cr-pace">${PACES.map((x) => `<label class="cr-opt"><input type="radio" name="pace" value="${esc(x.id)}"${(pick.pace || DEFAULT_PACE) === x.id ? " checked" : ""}> ${esc(x.label)}</label>`).join("")}</div>
      </fieldset>
      <button class="btn btn-secondary" type="submit">Recommend a pack</button>
    </form>
    <p class="cr-result" id="pick-result" aria-live="polite">${recParts ? `${esc(recParts.lead)}${recParts.link ? `<a href="#pack-${esc(rec.pack)}">${esc(recParts.link)}</a>` : ""}${esc(recParts.tail)}` : ""}</p>
  </section>` : "";
  // A self-hosted copy whose operator turned credits on before every setting
  // was there (src/card-setup.js): it says so, and its log names the settings.
  const notReady = !salesEnabled && creditsNotReadyHere();
  const closed = notReady ? `
    <div class="pcard" id="credits-not-ready" style="max-width:720px;margin:0 auto;">
      <div class="k">Not ready yet</div>
      <p style="margin:var(--sp-2) 0 0;">Prepaid credits are not ready on this server yet, so nothing is sold here. Its operator still has settings to finish.</p>
      <p style="margin:var(--sp-3) 0 0;">You can <a href="/pricing">pay per call from a wallet</a>, with no account.</p>
    </div>` : `
    <div class="pcard" style="max-width:720px;margin:0 auto;">
      <div class="k">Not on sale right now</div>
      <p style="margin:var(--sp-2) 0 0;">We are not selling prepaid balances at the moment. Keys already issued keep working and
      spend down exactly as before, so nothing is stranded.</p>
      <p style="margin:var(--sp-3) 0 0;">Two ways to pay are open: <a href="/pricing">pay per call from a wallet</a> over x402 or
      MPP, with no account and no balance to top up, ${cardReportsOnSale() ? 'or <a href="/reports">buy a finished report by card</a>' : "or use the free tools with no payment"}.</p>
    </div>`;
  const body = `
<div class="wrap ml-col">
  <section class="hero">
    <div class="eyebrow">Prepaid credits · ${salesEnabled ? "no crypto needed" : notReady ? "not ready yet" : "issued keys"}</div>
    <h1 class="ml-h1-display">${salesEnabled ? `One ${creditsCryptoOn() ? "balance" : "card"}, <em>500+ tools.</em>` : notReady ? "Prepaid credits, <em>not ready yet.</em>" : "Prepaid credits, <em>for keys already issued.</em>"}</h1>
    ${salesEnabled ? `<p class="cr-answer" id="credits-answer">${creditsCryptoOn() ? "Pay-per-call tools for AI agents, paid by credit card. Crypto is an option, not a requirement." : "Pay-per-call tools for AI agents, paid by credit card with no crypto needed."}</p>
    ` : ""}<p class="lede">${salesEnabled
      ? `Buy credits once by ${creditsPayPlain()}, ${creditsUsePhrase()}: each call is paid from your balance at list price, only when it succeeds.`
      : "This page is for holders of a key already issued. Send the key as a Bearer token on a paid route: it is debited per request at list price, only when the call succeeds. Wallet-scoped routes (memory, usage) need a wallet and refuse a key."}</p>
    <div class="trust"><span><span class="dot"></span> Debited only on a successful call</span><span><span class="dot"></span> No expiry date</span>${salesEnabled ? '<span><span class="dot"></span> No fees</span><span><span class="dot"></span> ' + unspentRefundTrust() + '</span><span><span class="dot"></span> Secured by Stripe</span>' : ""}</div>${salesEnabled ? "" : `
    <p class="note" id="credits-inactive">${CREDITS_INACTIVE_SENTENCE}</p>`}
    ${salesEnabled && query.canceled !== undefined ? `<p class="cr-canceled" id="checkout-note" role="status">${CHECKOUT_CANCELED}</p>` : ""}${salesEnabled ? backToToolHtml(cameFrom) : ""}
  </section>${salesEnabled && connector ? connectorBox(baseUrl) : ""}
  <section>
    ${salesEnabled && creditsPersonalUsOn() ? `<p class="cr-who" id="credits-personal"><strong>Buying for yourself?</strong> ${personalUseNote()}</p>` : ""}
    ${salesEnabled ? `<noscript><p>Buying a pack needs JavaScript.</p></noscript>${cards}` : `<div class="products">${closed}</div>`}
    ${salesEnabled ? `<p class="cr-check" id="credits-methods">${payMethodsLine()} <a href="${REFUNDS_PATH}#credits">How refunds work</a>.</p>
    <p class="cr-check" id="credits-no-code">No code needed: once you have paid, you can run several everyday tools with a button on your <a href="${ACCOUNT_PATH}">balance page</a>${connector ? `, or <a href="#claude">add Agent402 to your AI app</a> and sign in with your email` : ""}.</p>` : ""}
    ${salesEnabled ? `<p class="cr-check" id="credits-balance-line">Check your balance any time at <a href="${ACCOUNT_PATH}">${esc(baseUrl)}${ACCOUNT_PATH}</a>. A tool that is free without a key is debited at its list price when your key is sent; <code>agent402-mcp</code> and <code>agent402-client</code> run those tools free and leave the key out.</p>` : ""}
  </section>
  ${salesEnabled ? `<section class="cr-know" aria-labelledby="know-h">
    <h2 id="know-h">Good to know</h2>
    <ul>
      ${connector ? `<li>${esc(START_TEAM_NOTE)} ${esc(CLAUDE_NAME_NOTICE)}</li>
      ` : ""}<li>You sign in with your email before you pay, and your bank may ask you to confirm the payment.</li>
      <li>A balance holds at most $${(creditsBalanceMaxCents() / 100).toFixed(0)}. Ask for the unspent balance back from your <a href="${ACCOUNT_PATH}">balance page</a>: it goes to the payment method that paid. <a href="${REFUNDS_PATH}#credits">Refund rules</a>.</li>
      <li id="credits-inactive">${CREDITS_INACTIVE_SENTENCE}</li>
      <li id="credits-promo-refund">${PROMO_REFUND_SENTENCE}</li>${creditsPromoCodesOn() ? `
      <li id="credits-promo">${PROMO_CODE_NOTE}</li>` : ""}
      <li>Credits are sold ${creditsUsePhrase()}. Memory and usage calls, and calls that buy from an outside seller, are paid from a crypto wallet (an account that holds digital dollars), not from credits.</li>
    </ul>
  </section>` : ""}${picker}
  <section id="developers">
    ${salesEnabled ? `<h2 class="cr-dev-h">For developers</h2>` : ""}
    <p class="note">${salesEnabled ? 'Your key is shown once after paying and emailed to you. It pays from your own code with one header · ' : ""}keep it secret · balance at <span style="font-family:var(--font-mono);white-space:nowrap;">GET /api/credits/balance</span>${salesEnabled ? ' · refund with <span style="font-family:var(--font-mono);white-space:nowrap;">POST /api/credits/refund</span> · <a href="/credits/spend">see a key\'s spend, limits and activity</a> · guides: <a href="/pay-per-call-api">a first call by card</a>, <a href="/paid-mcp-tools">our connector for Claude</a>, <a href="/guides/one-api-for-search-screenshots-pdf-ocr">search, screenshots, PDF and OCR</a>' : ""}${salesEnabled ? ' · an agent that holds a crypto wallet can pay per call with no key (<a href="/how-to-pay">how to pay</a>)' : " · agents with a wallet pay per call over x402 / MPP"}</p>
    <div class="hm-obsidian" style="border-radius:var(--radius);background:var(--obsidian-bg);border:1px solid var(--obsidian-border);color:var(--on-panel);padding:var(--sp-5) var(--sp-6);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--on-panel-dim);margin-bottom:var(--sp-3);">How it works</div>
      <div class="ml-code ml-code-wrap" data-name="the calls" style="margin:0"><pre><span style="color:var(--on-panel-faint);"># a paid tool, any language - just the header</span>
${ex ? `${esc(exCall)}
<span style="color:var(--accent-lit);">HTTP/2 200</span>  X-Credits-Balance: ${esc(ex.after)}   <span style="color:var(--on-panel-faint);"># 20.000 before, less one $${esc(String(ex.price))} call</span>
` : ""}
<span style="color:var(--on-panel-faint);"># a report, the same way: it runs as a job (202 with its link)</span>
curl -X POST -H "Authorization: Bearer a402_…" -H "Prefer: respond-async" -H "content-type: application/json" \\
  -d '{"query":"How do agent payment protocols differ?"}' ${esc(baseUrl)}/v1/research
<span style="color:var(--on-panel-faint);"># then read the job until its report is ready</span>
curl ${esc(baseUrl)}/api/jobs/{id}

<span style="color:var(--on-panel-faint);"># balance</span>
curl -H "Authorization: Bearer a402_…" ${esc(baseUrl)}/api/credits/balance${salesEnabled ? `

<span style="color:var(--on-panel-faint);"># refund the unspent balance to the payment method that paid (disables the key)</span>
curl -X POST -H "Authorization: Bearer a402_…" ${esc(baseUrl)}/api/credits/refund` : ""}</pre></div>
    </div>
  </section>
</div>
${ledgerFooterCompact()}
<script src="/js/credits.js"></script>`;
  // Sales off: the head, the snippet and the structured data must not offer
  // what the page refuses. An InStock Offer here was a purchase search engines
  // and agents could read while checkout answered 503.
  if (!salesEnabled) return ledgerShell({
    title: notReady ? "Agent402 Credits: not ready yet" : "Agent402 Credits: for keys already issued",
    description: "Prepaid credits are not on sale. Keys already issued keep working: send the key as a Bearer token on a paid route and it is debited only on success.",
    canonical: `${baseUrl}/credits`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS, body,
    // Kept for key holders who follow a link, out of search results.
    robots: "noindex, follow",
  });
  return ledgerShell({
    title: "Pay-per-call tools for AI agents by card: Agent402 Credits",
    // Fits the 155-character snippet whole with the packs' range; no claim
    // about accounts (a buyer signs in with an email before paying).
    description: `Buy ${dollarRange(Object.values(packs))} of credits by ${creditsPayPhrase()}, get a key for 500+ paid tools. Debited only on success${isHostedService() ? "; unspent balance refunded on request" : ""}.`,
    canonical: `${baseUrl}/credits`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS + CREDITS_CSS, body,
    jsonLd: { "@context": "https://schema.org", "@type": "Product", "@id": `${baseUrl}/credits#product`, name: "Agent402 prepaid credits", description: "Prepaid credits for every pay-per-call tool and report, debited per successful call.", image: `${baseUrl}/card.png`, url: `${baseUrl}/credits`, brand: { "@type": "Brand", name: brandName() }, offers: Object.entries(packs).map(([key, p]) => ({ "@type": "Offer", name: `${p.label} ($${(p.cents / 100).toFixed(0)})`, price: (p.cents / 100).toFixed(2), priceCurrency: "USD", url: `${baseUrl}/credits`, availability: "https://schema.org/InStock", seller: sellerOrgLd(baseUrl) })) },
  });
}

/** What the page says of an unspent balance: the hosted service's promise, or
 *  on a copy what the software does and the operator's own terms. */
export function unspentRefundTrust(who = operatorIdentity()) {
  if (who.hosted) return "Unspent balance refunded on request";
  return `Ask for an unspent balance back from your balance page${who.refundUrl ? ` (<a href="${esc(who.refundUrl)}" rel="noopener" style="color:inherit;">the operator's refund terms</a>)` : ""}`;
}

// "$2 to $50" from the packs on offer (smallest first); one pack reads "$5".
export function dollarRange(ps) {
  const d = ps.map((p) => `$${(p.cents / 100).toFixed(0)}`);
  return d.length > 1 ? `${d[0]} to ${d[d.length - 1]}` : d[0] || "";
}

// The card's text takes the card's width, from its left edge (the shared card
// centers a short notice at 460px).
const THANKS_CSS = `
  /* Room is kept only while the key loads, so nothing under it jumps. */
  #app:has(.spin){min-height:100vh}
  #app:has(.spin)~.note{visibility:hidden}
  .status.status-left{text-align:left}
  .status.status-left p,.status p{max-width:none}
  .status .ml-code{margin:var(--sp-4) 0}
  .th-steps{margin:0 0 var(--sp-4);padding-left:var(--sp-5);line-height:1.7;color:var(--ink)}
  .th-key{margin-top:var(--sp-6);padding-top:var(--sp-5);border-top:1px solid var(--hairline)}
  @media (min-width:600px){.status .report-actions>*{flex:0 1 auto}}
`;
export function creditsThanksPage(sessionId, baseUrl, { connector = creditsConnectorOn(), start = [], tool = null } = {}) {
  const body = `
<div class="wrap ml-col" style="padding-top:var(--head-top);">
  ${breadcrumbNav([HOME_CRUMB, ["Credits", "/credits"], ["Your credits", "/credits/thanks"]])}
  <header class="page-head"><h1>Your credits</h1>${backToToolHtml(tool, { hidden: true })}</header>
  <div id="app" data-session="${esc(sessionId)}"${connector ? ` data-connector="${esc(baseUrl)}${CREDITS_CONNECTOR_PATH}" data-install="${esc(connectorInstallLink(`${baseUrl}${CREDITS_CONNECTOR_PATH}`))}"` : ""}><div class="status"><h2><span class="spin"></span>Loading your credits…</h2><p>One moment.</p></div></div>
  <noscript>${STYLE_OPEN}#app{display:none}#app~.note{visibility:visible!important}</style><p>This page needs JavaScript to show your key. We also email it to you.</p></noscript>
  ${connector ? `<p class="note">${esc(CLAUDE_PLAN_NOTE)}</p>` : ""}
  <div id="start-here"></div>
  ${startTemplate(start, { connector, primary: false })}${newsletterFormHtml({ source: "thanks", box: true })}${newsletterScript()}
</div>
${ledgerFooterCompact({ newsletter: false })}
${start.length ? `<script src="/js/credits-run.js"></script><script src="/js/credits-start.js"></script>` : ""}<script src="/js/credits-thanks.js"></script>`;
  return ledgerShell({
    title: "Your credits - Agent402",
    description: "Your Agent402 prepaid credits key.",
    canonical: `${baseUrl}/credits`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS + THANKS_CSS + START_CSS + CREDITS_RUN_CSS, body, robots: "noindex, nofollow",
  });
}
