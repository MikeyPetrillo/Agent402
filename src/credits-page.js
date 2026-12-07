// Served pages for prepaid card credits: /credits (buy a pack, how to use the
// key) and /credits/thanks (claims the key ONCE and shows it). Shared ledger
// shell + REPORTS_CSS; external JS (site CSP drops inline script).
import { sellablePacks } from "./credits.js";
import { creditsBalanceMaxCents, creditsConnectorOn, CREDITS_CONNECTOR_PATH, CREDITS_INACTIVE_SENTENCE, PROMO_REFUND_SENTENCE, creditsPersonalUsOn, creditsUsePhrase, personalUseNote, creditsPromoCodesOn, PROMO_CODE_NOTE, creditsPayPhrase } from "./credits-sales.js";
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";
import { REPORTS_CSS } from "./human-reports-page.js";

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

/** The connector line: an MCP app (Claude, Cursor) signs in by email and pays
 *  from the balance, with no key to paste. Only while the connector is on. */
const connectorNote = (baseUrl) => `<p class="note">Using Claude, Cursor or another MCP app? Give it the connector address <span style="font-family:var(--font-mono);overflow-wrap:anywhere;">${esc(baseUrl)}${CREDITS_CONNECTOR_PATH}</span>: it asks for your purchase email, then pays from your balance under a daily cap you set, with no key to paste. Each app's setup is on <a href="/start">the start page</a>.</p>`;

export function creditsPage(baseUrl, salesEnabled = false, catalog = {}, { connector = creditsConnectorOn() } = {}) {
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
  const cards = Object.entries(packs).map(([key, p]) => `
    <div class="pcard" data-pack="${esc(key)}" style="text-align:center;">
      <div class="k">${esc(p.label)}</div>
      <div style="font-family:var(--font-mono);font-size:var(--fs-3xl);color:var(--ink);letter-spacing:-.02em;margin:6px 0 2px;">$${(p.cents / 100).toFixed(0)}</div>
      <p style="margin:4px 0 16px;">${esc(p.note || "")}</p>
      <button class="btn btn-primary" style="width:100%;justify-content:center" data-pack-buy="${esc(key)}">Buy $${(p.cents / 100).toFixed(0)} of credits →</button>
      <div class="err" id="err-${esc(key)}"></div>
    </div>`).join("");
  const closed = `
    <div class="pcard" style="max-width:720px;margin:0 auto;">
      <div class="k">Not on sale right now</div>
      <p style="margin:8px 0 0;">We are not selling prepaid balances at the moment. Keys already issued keep working and
      spend down exactly as before, so nothing is stranded.</p>
      <p style="margin:12px 0 0;">Two ways to pay are open: <a href="/pricing">pay per call from a wallet</a> over x402 or
      MPP, with no account and no balance to top up, or <a href="/reports">buy a finished report by card</a>.</p>
    </div>`;
  const body = `
<div class="wrap">
  <section class="hero">
    <div class="eyebrow">Prepaid credits · ${salesEnabled ? "no wallet" : "issued keys"}</div>
    <h1>${salesEnabled ? "One card, <em>500+ tools.</em>" : "Prepaid credits, <em>for keys already issued.</em>"}</h1>
    <p class="lede">${salesEnabled
      ? `Buy credits once by ${creditsPayPhrase()} and get a key, ${creditsUsePhrase()}: no wallet, no signature per call. Each paid call is debited at list price only when it succeeds, and the unspent balance is refunded on request to the payment method that paid. Wallet-scoped routes (memory, usage) and routes that buy from an outside seller take a wallet.`
      : "This page is for holders of a key already issued. Send the key as a Bearer token on a paid route: it is debited per request at list price, only when the call succeeds. Wallet-scoped routes (memory, usage) need a wallet and refuse a key."}</p>
    <div class="trust"><span><span class="dot"></span> Debited only on a successful call</span><span><span class="dot"></span> No expiry date</span>${salesEnabled ? '<span><span class="dot"></span> No fees</span><span><span class="dot"></span> Unspent balance refunded on request</span><span><span class="dot"></span> Secured by Stripe</span>' : ""}</div>
    <p class="note" id="credits-inactive">${CREDITS_INACTIVE_SENTENCE}</p>${salesEnabled ? `
    <p class="note" id="credits-promo-refund">${PROMO_REFUND_SENTENCE}</p>` : ""}${salesEnabled && creditsPersonalUsOn() ? `
    <p class="note" id="credits-personal">${personalUseNote()}</p>` : ""}${salesEnabled && creditsPromoCodesOn() ? `
    <p class="note" id="credits-promo">${PROMO_CODE_NOTE}</p>` : ""}
  </section>
  <section>
    <div class="products">${salesEnabled ? cards : closed}</div>
    ${salesEnabled && connector ? connectorNote(baseUrl) : ""}
    ${salesEnabled ? `<p class="note">Already bought credits? <a href="/credits/account">Sign in with your purchase email</a> to see your balance and its history, add to it, ask for the unspent balance back or issue a new key.</p>
    ` : ""}<p class="note">${salesEnabled ? `You sign in with your email before you pay, and your bank may ask you to confirm the payment · your key is shown once after paying and emailed to you · a balance holds at most $${(creditsBalanceMaxCents() / 100).toFixed(0)} · refund the unspent balance to the payment method that paid with <span style="font-family:var(--font-mono);white-space:nowrap;">POST /api/credits/refund</span> and the key, or from your balance page · ` : ""}keep it secret · balance at <span style="font-family:var(--font-mono);white-space:nowrap;">GET /api/credits/balance</span>${salesEnabled ? ' · <a href="/credits/spend">see a key\'s spend, limits and activity</a>' : ""} · agents with a wallet pay per call over x402 / MPP</p>
  </section>
  <section>
    <div class="hm-obsidian" style="border-radius:var(--radius);background:var(--obsidian-bg);border:1px solid var(--obsidian-border);color:var(--on-panel);padding:26px 28px;">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--on-panel-dim);margin-bottom:12px;">How it works</div>
      <div class="ml-code ml-code-wrap" data-name="the calls" style="margin:0"><pre><span style="color:var(--on-panel-faint);"># a paid tool, any language - just the header</span>
${ex ? `${esc(exCall)}
<span style="color:var(--accent-lit);">HTTP/2 200</span>  X-Credits-Balance: ${esc(ex.after)}   <span style="color:var(--on-panel-faint);"># 20.000 before, less one $${esc(String(ex.price))} call</span>
` : ""}
<span style="color:var(--on-panel-faint);"># a report, the same way</span>
curl -X POST -H "Authorization: Bearer a402_…" -H "content-type: application/json" \\
  -d '{"ticker":"AAPL"}' ${esc(baseUrl)}/v1/dossier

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
    title: "Agent402 Credits: for keys already issued",
    description: "Prepaid credits are not on sale. Keys already issued keep working: send the key as a Bearer token on a paid route and it is debited only on success.",
    canonical: `${baseUrl}/credits`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS, body,
    // Kept for key holders who follow a link, out of search results.
    robots: "noindex, follow",
  });
  return ledgerShell({
    title: "Agent402 Credits: prepaid card credits for 500+ tools",
    // Fits the 155-character snippet whole with every pack listed; no claim
    // about accounts (a buyer signs in with an email before paying).
    description: `Buy ${dollarList(Object.values(packs))} by ${creditsPayPhrase()}, get a key for 500+ paid tools. Debited only on success; unspent balance refunded on request.`,
    canonical: `${baseUrl}/credits`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS, body,
    jsonLd: { "@context": "https://schema.org", "@type": "Product", "@id": `${baseUrl}/credits#product`, name: "Agent402 prepaid credits", description: "Prepaid card credits for every pay-per-call tool and report, debited per successful call.", image: `${baseUrl}/card.png`, url: `${baseUrl}/credits`, brand: { "@type": "Brand", name: "Agent402" }, offers: Object.entries(packs).map(([key, p]) => ({ "@type": "Offer", name: `${p.label} ($${(p.cents / 100).toFixed(0)})`, price: (p.cents / 100).toFixed(2), priceCurrency: "USD", url: `${baseUrl}/credits`, availability: "https://schema.org/InStock", seller: { "@type": "Organization", name: "Havok Holdings LLC" } })) },
  });
}

// "$5, $10 or $20" from the packs on offer.
function dollarList(ps) {
  const d = ps.map((p) => `$${(p.cents / 100).toFixed(0)}`);
  return d.length > 1 ? `${d.slice(0, -1).join(", ")} or ${d[d.length - 1]}` : d[0] || "";
}

export function creditsThanksPage(sessionId, baseUrl, { connector = creditsConnectorOn() } = {}) {
  const body = `
<div class="wrap" style="padding-top:28px;">
  <div id="app" data-session="${esc(sessionId)}"${connector ? ` data-connector="${esc(baseUrl)}${CREDITS_CONNECTOR_PATH}"` : ""}><div class="status"><h2><span class="spin"></span>Minting your key…</h2><p>One moment.</p></div></div>
</div>
${ledgerFooterCompact()}
<script src="/js/credits-thanks.js"></script>`;
  return ledgerShell({
    title: "Your credits key - Agent402",
    description: "Your Agent402 prepaid credits key.",
    canonical: `${baseUrl}/credits`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS, body, robots: "noindex, nofollow",
  });
}
