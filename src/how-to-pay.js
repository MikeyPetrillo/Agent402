// /how-to-pay: a buyer's path from nothing to a paid call on every rail this
// server takes: x402 (a stablecoin on each chain in src/rails.js), MPP (the
// tempo, evm and stripe methods the 402 offers), prepaid credits (while they
// are on sale, or a key already issued), and the free proof-of-work tier.
//
// Nothing here is typed that the code decides: the rail list and its count
// come from RAILS (the same table /.well-known/x402 reads), the MPP methods
// from mppMethodsSummary() at render time (so a self-host with no MPP key
// shows none), the credits state from creditsSalesEnabled(), the card floor
// from STRIPE_MIN_USD, the proof-of-work cost from the live difficulty, the
// idempotency window from its store, and every price from the catalog passed
// in. The settlement rule is stated per rail, because it differs: x402, the
// MPP evm method, a Tempo charge, a card and credits all settle only after a
// final 200; a Tempo push transfer is on chain before the call, so an answer
// that never arrives is booked as owed. Lightning (src/lightning-pay-copy.js)
// gets its own section while any of its wires is switched on: it is paid
// before the run, and a failed run is owed and claimed back in sats.
import { markdownAlternate } from "./markdown-negotiation.js";
import { FAILED_CALL_SENTENCE, SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { usdToBaseUnits } from "./base-units.js";
import { siteOrgLd } from "./site-org.js";
import { GUIDE_SITE, GUIDE_SITE_NAME, guideLink, guideText } from "./ask402-links.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { RAILS, railKey, x402EvmOnly, liveRails } from "./rails.js";
import { mppMethodsSummary, visaCliMppSentence } from "./mpp-offers.js";
import { mppOfferGateSentence } from "./mpp-offer-gate.js";
import { connectorWires } from "./connector-pay.js";
import { mppFlagshipRows, mppFlagshipSnippet, MPP_FLAGSHIP_SNIPPET_SLUG } from "./mpp-flagship.js";
import { STRIPE_MIN_USD } from "./mpp-stripe.js";
import { creditsSalesEnabled, creditsKeyQualifier, CREDITS_INACTIVE_SENTENCE } from "./credits-sales.js";
import { creditsPurchaseAgentSentence } from "./credits-purchase-copy.js";
import { powCostPhrase, POW_DIFFICULTY, isComputePayable } from "./pow.js";
import { FREE_TIER_LIMITS_WORDS } from "./rate-limit.js";
import { trialSentence, creditsNoSdkSentence, CREDITS_BUYER_SENTENCE } from "./no-wallet-paths.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";
import { IDEM_MAX_BODY_LABEL } from "./idempotency-limits.js";
import { gatewayOfferPublic } from "./gateway-nanopayments.js";
import { smallHeaderLimitText } from "./payment-required-compact.js";
import { listAnd, mono, eyebrow, h2, h3, p, link, code, pre, section, th, thead, td, row, table as sharedTable } from "./page-html.js";
import { getWalletHtml, WALLET_SETUP_COMMAND, CLAUDE_CODE_ADD_COMMAND } from "./get-a-wallet.js";
import { creditsKeyCommand } from "./start-page.js";
import { awsPresence, AWS_BILL_HEADING } from "./aws-presence.js";
import { AWS_MARK_NOTICE } from "./mark-notices.js";
import { lightningFacts, lightningWireRows, lightningSnippets, lightningClaimSnippet } from "./lightning-pay-copy.js";
import { manyCallsOptions, returningWalletLine, firstCallLine } from "./buyer-offers-copy.js";
import { SUCCESS_ANSWER } from "./chargeable-answer.js";

const NUM_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen"];
const words = (n) => NUM_WORDS[n] || String(n);
const listOr = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} or ${xs[1]}` : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
const priceUsd = (p) => Number(String(p ?? "").replace(/[^0-9.]/g, ""));

const TOC = [
  ["#rule", "One rule on every rail"],
  ["#credits", "By card: prepaid credits"],
  ["#x402", "x402: a stablecoin from a wallet"],
  ["#mpp", "MPP: Tempo, EVM and card"],
  ["#lightning", "Lightning: bitcoin, paid first"],
  ["#many", "Many calls on one payment"],
  ["#wallet-prices", "Lower prices for a wallet"],
  ["#aws", "On your AWS bill"],
  ["#free", "Free with proof-of-work"],
  ["#mcp", "From an MCP host"],
  ["#failed", "When a call fails"],
  ["#check", "Where to check"],
];

const table = (cols, rows) => sharedTable(cols, rows, "hp-scroll");
const tdMono = (t, style = "") => td(`<span style="${mono}font-size:var(--fs-sm);color:var(--ink);">${t}</span>`, style);

/** The catalog entry for a slug, or null without a catalog. */
function defOf(catalog, slug) {
  if (!catalog) return null;
  for (const d of Object.values(catalog)) if (d && d.slug === slug) return d;
  return null;
}

export function howToPayPage(baseUrl, catalog = null, { networks = null, capDropped = "" } = {}) {
  // The chains this instance takes, from the networks enabled at boot (the
  // same filter /.well-known/x402 applies); without the list, the full table.
  const enabledSet = Array.isArray(networks) ? new Set(networks.map((n) => String(n).toLowerCase())) : null;
  const rails = enabledSet ? liveRails().filter((r) => enabledSet.has(railKey(r))) : RAILS;
  const canonical = `${baseUrl}/how-to-pay`;
  const title = "How to pay for a call: x402, MPP or proof-of-work";
  const description =
    "How to make a first paid call on every rail Agent402 takes: x402 on each listed chain, MPP, or the free proof-of-work tier, with a snippet to paste.";

  // ---- derived facts -------------------------------------------------------
  const usdcRails = rails.filter((r) => r.asset === "USDC");
  const otherRails = rails.filter((r) => r.asset !== "USDC");
  const evmRails = rails.filter((r) => typeof r.chainId === "number");
  const nonEvmRails = rails.filter((r) => typeof r.chainId !== "number");
  const railCount = words(rails.length);
  const railPhrase = `USDC on ${listAnd(usdcRails.map((r) => r.name))}${otherRails.length ? `, plus ${listAnd(otherRails.map((r) => `${r.asset} on ${r.name}`))}` : ""}`;

  const probe = defOf(catalog, "hash");
  const probePrice = probe ? probe.price : null;
  const probeAmount = probe ? String(usdToBaseUnits(priceUsd(probe.price), 6)) : "<amount>";
  const extract = defOf(catalog, "extract");
  const priceTag = (d, slug) => (d ? esc(d.price) : `the price on ${link("/api/pricing", "/api/pricing")} for ${code(slug)}`);

  const tools = catalog ? Object.values(catalog).filter((d) => d && d.slug) : [];
  const freeCount = tools.filter((d) => isComputePayable(d)).length;
  const evmOnlyCount = tools.filter((d) => x402EvmOnly(d)).length;

  const mpp = mppMethodsSummary();
  const mppRows = catalog ? mppFlagshipRows(catalog) : [];
  const snipRow = mppRows.find((r) => r.slug === MPP_FLAGSHIP_SNIPPET_SLUG) || mppRows[0] || null;
  const mppSnippet = snipRow
    ? mppFlagshipSnippet(snipRow, baseUrl, snipRow.slug === "crypto-price" ? "?coins=BTC,ETH&currency=usd" : "")
    : `import { Mppx, tempo, evm } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY);
const mppx = Mppx.create({ methods: [tempo.charge({ account }), evm.charge({ account, currencies: [evm.assets.base.USDC, evm.assets.celo.USDC] })] });

// the first request returns 402, mppx pays and retries
const res = await mppx.fetch("${baseUrl}/api/uuid");
console.log(res.status, res.headers.get("payment-receipt"), await res.json());`;

  const creditsOn = creditsSalesEnabled();
  // Lightning: null while every one of its wires is off, so nothing here offers it.
  const ln = lightningFacts();
  const md = (t) => String(t).split("`").map((seg, i) => (i % 2 ? code(seg) : esc(seg))).join("");
  // Section numbers follow the sections this instance shows.
  let sectionNo = 0;
  const num = () => String(++sectionNo).padStart(2, "0");
  const idemMinutes = Math.round(IDEM_TTL_MS / 60000);

  // ---- structured data -------------------------------------------------------
  const orgLd = siteOrgLd(baseUrl);
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["How to pay", "/how-to-pay"]]);
  const howToLd = { "@type": "HowTo", "@id": `${canonical}#howto`, name: "Pay for one Agent402 call", description, step: [
    { "@type": "HowToStep", name: "Ask", text: "Send the request with no payment. The answer is 402 Payment Required with the price and every way to pay it." },
    { "@type": "HowToStep", name: "Pay", text: "Sign the payment with your wallet key (or present a credits key, or a solved proof-of-work puzzle) and repeat the identical request with the credential in a header." },
    { "@type": "HowToStep", name: "Read the receipt", text: `A 200 carries the result and a receipt header naming the settlement; a 4xx or 5xx on x402, MPP evm, Tempo charge, card and credits is not charged. ${SETTLE_FIRST_SENTENCE}` },
  ] };

  const extraCss = `
/* A column head is a one-line label where the table has room for it. */
@media (min-width:1024px){.hp-scroll thead th{white-space:nowrap}}
.hp-scroll{overflow-x:auto;max-width:100%;margin:0 0 var(--sp-5)}
.hp-scroll table{min-width:560px}
.hp-more{border:1px solid var(--hairline);background:var(--card);margin:0 0 var(--sp-5);max-width:var(--measure);border-radius:var(--radius);}
.hp-more>summary{cursor:pointer;padding:var(--sp-3h) var(--sp-4h);font-weight:600;font-size:var(--fs-base);color:var(--ink)}
.hp-more[open]>summary{border-bottom:1px solid var(--hairline)}
.hp-more>p{padding:var(--sp-3h) var(--sp-4h)}
@media (max-width:900px){.hp-2col{grid-template-columns:minmax(0,1fr)!important}}
`;

  // AWS Marketplace: null until the public listing is named (src/aws-presence.js).
  const aws = awsPresence();
  // The first-call and returning-wallet lines, each only while its switch is on.
  const walletPrices = [firstCallLine(catalog), returningWalletLine()].filter(Boolean);
  const tocHtml = TOC.filter(([href]) => (href !== "#credits" || creditsOn) && (href !== "#lightning" || ln) && (href !== "#aws" || aws) && (href !== "#wallet-prices" || walletPrices.length)).map(([href, label]) =>
    `<a href="${href}" style="padding:var(--sp-3) var(--sp-4h);border-bottom:1px solid var(--panel-rule);text-decoration:none;color:var(--on-panel-soft);font-size:var(--fs-md);">${esc(label)}</a>`
  ).join("");

  // ---- rails table -----------------------------------------------------------
  const railsRows = rails.map((r) => row([
    `<th scope="row" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);color:var(--ink);white-space:nowrap;">${esc(r.name)}</th>`,
    tdMono(esc(r.asset)),
    td(r.chainId ? "EVM: the facilitator sponsors gas, so the wallet needs only the stablecoin" : `${esc(r.name)} wallet and its own x402 scheme package`),
    tdMono(`<span style="color:var(--faint);">${esc(r.caip2)}</span>`),
  ])).join("");

  // ---- MPP methods ----------------------------------------------------------------
  const mppMethodRows = [];
  if (mpp.tempo) mppMethodRows.push(row([tdMono("tempo"), td(`${esc(listOr(mpp.tempo.currencies.map((c) => c.label)))} on Tempo`), td("A key holding the stablecoin on Tempo. The challenge is settled natively through Tempo; withheld on identity-bound and long-running routes.")]));
  if (mpp.evm) mppMethodRows.push(row([tdMono("evm"), td(`USDC on ${esc(listOr(mpp.evm.rails.map((r) => r.chain)))}`), td("The same EVM key as x402: the credential is the same signed EIP-3009 authorization, settled by the same facilitator at the same price.")]));
  if (mpp.stripe) mppMethodRows.push(row([tdMono("stripe"), td(`card, on routes priced $${mpp.stripe.minUsd.toFixed(2)} or more`), td(`A shared payment token issued by a card wallet your agent holds. The charge is captured only after ${SUCCESS_ANSWER}.`)]));
  if (mpp.lightning && ln) mppMethodRows.push(row([tdMono("lightning"), td(`bitcoin in sats over Lightning, on routes priced ${esc(ln.floor)} or more`), td(`A Lightning wallet that pays a BOLT11 invoice and returns its preimage. Paid before the tool runs: ${link("#lightning", "Lightning")}, below.`)]));
  const mppTable = mppMethodRows.length
    ? table(["method", "pays with", "what you need"], mppMethodRows.join(""))
    : p(`This instance has no MPP method switched on, so its 402s carry the x402 offer only. The hosted service lists the methods it takes in ${link("/.well-known/x402", "/.well-known/x402")} under ${code("mpp")}.`);
  const visaCli = mpp.tempo ? visaCliMppSentence() : "";
  const mppOrder = mpp.enabled ? `The 402 lists the methods in this order: ${esc(mpp.order.join(", then "))}. A stock mppx client takes the first one it holds a method for.${visaCli ? ` ${esc(visaCli)}` : ""}` : "";

  // ---- card ---------------------------------------------------------------------
  const cardHtml = mpp.stripe
    ? p(`<strong style="color:var(--ink);font-weight:700;">Card over MPP.</strong> On routes priced $${STRIPE_MIN_USD.toFixed(2)} or more the same 402 carries a ${code("stripe")} challenge. Your agent presents a shared payment token from its card wallet in ${code("Authorization: Payment")}; the card is captured only after the handler has answered with a 200, and a 4xx or 5xx on the card path leaves nothing captured. A person can also buy a finished report by card at ${link("/reports", "/reports")} with no agent at all.`)
    : p(`<strong style="color:var(--ink);font-weight:700;">Card.</strong> The hosted service offers a card method over MPP on routes priced $${STRIPE_MIN_USD.toFixed(2)} or more; this instance does not have it switched on. A person can buy a finished report by card at ${link("/reports", "/reports")} where that storefront is open.`);

  // ---- Lightning -------------------------------------------------------------------
  // A function, so its section number is taken where it renders.
  const lnSection = () => (ln ? section("lightning", `
  ${eyebrow(`${num()} / LIGHTNING`)}
  ${h2("Lightning: bitcoin, paid before the run.")}
  ${p(md(`This server also takes bitcoin, in sats, over ${listAnd(ln.wires.map((w) => w.name))}. ${ln.where} ${ln.offer}`))}
  ${p(md(`${ln.final} ${ln.payer} ${ln.missing}`))}
  ${table(["wire", "the 402 carries", "you send", "a 200 carries"], lightningWireRows().map((r) => row([tdMono(esc(r.wire)), td(md(r.offer)), td(md(r.send)), td(md(r.receipt))])).join(""))}
  ${h3("Pay it")}
  ${lightningSnippets(baseUrl).map((s) => pre(s.label, s.code)).join("\n  ")}
  ${h3("When the run fails")}
  ${p(md(`${ln.owed} ${ln.claim}`))}
  ${pre("claim a refund, then read its status", lightningClaimSnippet(baseUrl))}
`) : "");

  // ---- credits ---------------------------------------------------------------------
  const creditsLede = creditsOn
    ? p(`Prepaid credits are on sale at ${link("/credits", "/credits")}: a card checkout issues one ${code("a402_")} key, spent across the paid tools at list price, for an agent that will not hold a wallet.`)
    : p(`New credits are not on sale. A key already issued (${code("a402_...")}) keeps working exactly as described here; a new buyer pays per call with a wallet over x402 or MPP, or uses the free tier below.`);
  // The wallet top-up's line, empty unless that route sells. Built here, outside
  // the page template, so the template's own sentences read as they did.
  const purchaseSentence = creditsPurchaseAgentSentence(baseUrl);
  const creditsPurchaseLine = purchaseSentence && `\n  ${p(esc(purchaseSentence))}`;
  // The key as the way to pay with nothing to sign, and who buys it
  // (src/no-wallet-paths.js): built here too, and only while credits are on sale.
  const creditsNoSdkLine = (creditsOn && `\n  ${p(`${esc(creditsNoSdkSentence())} ${esc(CREDITS_BUYER_SENTENCE)}`)}`) || "";

  // A function, so its section number is taken where it renders: first of the
  // ways to pay while credits are on sale (the card route leads), after the
  // wallet rails otherwise.
  const creditsSection = () => section("credits", `
  ${eyebrow(`${num()} / PREPAID CREDITS`)}
  ${h2(creditsOn ? "By card: prepaid credits, a key instead of a wallet." : "Prepaid credits: a key instead of a wallet.")}
  ${creditsLede}${creditsPurchaseLine}${creditsNoSdkLine}
  ${h3("How a key pays")}
  ${pre("one header on any paid tool", `curl -X POST ${baseUrl}/api/extract \\
  -H "Authorization: Bearer a402_YOUR_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{"url":"https://example.com/article"}'
# 200 with the answer, and X-Credits-Balance: <what is left>

curl -H "Authorization: Bearer a402_YOUR_KEY" ${baseUrl}/api/credits/balance`)}
  ${p(`The gate authorizes before the handler runs (the balance must cover the route's list price), holds that amount, and debits it only on ${SUCCESS_ANSWER}; a 4xx or 5xx on credits releases the hold. The ${code("X-Credits-Balance")} header on every answer carries what is left. Credits never expire. ${CREDITS_INACTIVE_SENTENCE}`)}
  ${p(`Credits are refused on the identity-bound routes (memory, usage, attest, feedback), where the signed payer address is the identity; those take a wallet. The buyer SDK sends the key for you: pass it as ${code("creditsKey")} to ${code("new Agent402()")} and every paid call carries the header.`)}
`);

  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <div class="hp-2col" style="display:grid;grid-template-columns:1.1fr .9fr;gap:var(--sp-8);align-items:start;">
      <div>
        <h1 class="ml-h1-display">How to pay for <span style="color:var(--accent);">one call</span></h1>
        <p style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-5);"><strong style="color:var(--ink);font-weight:700;">Every paid route answers an unpaid request with a 402 naming the price and every way to pay it.</strong></p>
<p style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-5);">Pay ${creditsOn ? `by card with ${link("#credits", "prepaid credits")}, ` : ""}with a stablecoin from a wallet over ${link("/what-is-x402", "x402")} or ${link("/what-is-mpp", "MPP")}${ln ? `, in bitcoin over ${link("#lightning", "Lightning")}` : ""}, with a card${creditsOn ? " in the call" : ""} where the price allows it${creditsOn ? "" : ", with a prepaid key bought earlier"}${aws ? `, on your ${link("#aws", "AWS bill")} through AWS Marketplace` : ""}, or with a solved puzzle on the pure-CPU tools.</p>
        ${guideText(`<p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0;">New to x402 or MPP? ${guideLink(GUIDE_SITE, GUIDE_SITE_NAME)} explains both.</p>`)}
      </div>
      <div style="border:1px solid var(--hairline);background:var(--panel);border-radius:var(--radius);">
        <div style="padding:var(--sp-3) var(--sp-4h);border-bottom:1px solid var(--panel-rule-2);${mono}font-size:var(--fs-2xs);letter-spacing:.08em;color:var(--on-panel-dim);">ON THIS PAGE</div>
        <nav aria-label="On this page" style="display:flex;flex-direction:column;">${tocHtml}</nav>
      </div>
    </div>
  </div>
</header>

${section("rule", `
  ${eyebrow(`${num()} / THE RULE`)}
  ${h2("One handshake, and one rule about money.")}
  ${p(`The handshake is two requests: the first, unpaid, gets a 402 with the terms; the second repeats it with one payment header and gets the answer with a receipt.`)}
  ${p(`The rule is the order of operations: <strong style="color:var(--ink);font-weight:700;">the handler runs first, and the payment settles only after a response below 400 is ready</strong> (${ln ? "a Tempo push transfer and a Lightning payment are the exceptions" : "a Tempo push transfer is the exception"}, below). On x402, on MPP's evm method, on a Tempo charge, on a card and on credits, a 4xx or 5xx cancels settlement and nothing is charged; a 200 is charged only if its settlement then succeeds, and otherwise the answer is withheld behind a 402. ${FAILED_CALL_SENTENCE}`)}
`)}

${creditsOn ? `${creditsSection()}\n\n` : ""}${section("x402", `
  ${eyebrow(`${num()} / X402`)}
  ${h2("x402: stablecoin from your wallet.")}
  ${p(`x402 is served on every paid route. This server settles it on ${railCount} chain${rails.length === 1 ? "" : "s"}: ${esc(railPhrase)}.${capDropped ? ` ${esc(capDropped)}` : ""}`)}
  ${h3("What you need")}
  ${p(`A private key for a wallet that holds a little of the stablecoin on one chain from the table. The key never leaves your process: the client signs an authorization for exactly the quoted amount, and the facilitator moves the funds. ${evmOnlyCount ? `${evmOnlyCount} routes (the identity-bound and long-running report routes) take an EVM authorization only; ${link("/api/pricing", "/api/pricing")} lists each route's networks, and its 402 offers only those.` : ""}`)}
  ${p(getWalletHtml({ link, code }))}
  ${table(["chain", "asset", "wallet", "caip-2"], railsRows)}
  ${h3("See a quote, free")}
  ${pre("the 402 and what it carries", `curl -i -X POST ${baseUrl}/api/hash \\
  -H 'Content-Type: application/json' -d '{"text":"hello world"}'
# HTTP/2 402  (the same terms ride base64 in the PAYMENT-REQUIRED header)
# {"x402Version":2,"accepts":[{"scheme":"exact","network":"eip155:8453",
#   "amount":"${probeAmount}","asset":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
#   "payTo":"0x…","maxTimeoutSeconds":…}, … one entry per chain …]}`)}
  ${p(`${code("amount")} is in the asset's smallest unit (six decimals for USDC), so ${probePrice ? `${esc(probePrice)} reads as ${code(probeAmount)}` : `a price reads as its micro-units`}. Each accept entry names its ${code("network")}, ${code("asset")} and ${code("payTo")}.`)}
  <details class="hp-more"><summary>A small header limit</summary>${p(smallHeaderLimitText().split("`").map((seg, i) => (i % 2 ? code(seg) : esc(seg))).join(""), "margin:0;")}</details>
  ${h3("Pay it")}
  ${pre("JavaScript, EVM chains", `import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // keep your own ceiling in code instead
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch("${baseUrl}/api/extract", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://example.com/article" }),
});
console.log(res.status, res.headers.get("payment-response"), await res.json());`)}
  ${p(`That one wrapped ${code("fetch")} pays every route on the EVM chains at its catalog price.${nonEvmRails.length ? ` For ${esc(listAnd(nonEvmRails.map((r) => r.name)))}, register that chain's exact scheme on the same client.` : ""} The buyer SDK adds spend caps and a stable idempotency key:`)}
  ${pre("the buyer SDK, same fetch", `import { Agent402 } from "agent402-client";

const a = new Agent402({ fetch: payFetch, x402Client: client, maxPerCallUsd: 0.05, dailyLimitUsd: 2 });
const article = await a.call("extract", { url: "https://example.com/article" });`)}
  ${h3("What the receipt looks like")}
  ${pre("a settled 200", `HTTP/2 200
PAYMENT-RESPONSE: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6IjB4…
# base64 JSON: {"success":true,"transaction":"0x…","network":"eip155:8453","payer":"0x…"}
{ "title": "…", "markdown": "…", "wordCount": 1180 }`)}
  ${p(`${code("transaction")} is the on-chain settlement, checkable on the chain's explorer. A refused payment costs nothing and answers 402 again with a ${code("reason")}; ${link("/x402-test", "/x402-test")} lists them.`)}
`)}

${section("mpp", `
  ${eyebrow(`${num()} / MPP`)}
  ${h2("MPP: the same handshake in HTTP auth headers.")}
  ${p(`MPP, the ${link("/learn/mpp", "Machine Payments Protocol")}, carries the quote in ${code("WWW-Authenticate: Payment")} and the payment in ${code("Authorization: Payment")}, and the settled answer returns a ${code("Payment-Receipt")}. One 402 carries the x402 offer and the MPP challenges; your client picks.${mpp.enabled && mppOfferGateSentence({ code }) ? ` ${mppOfferGateSentence({ code })}` : ""}`)}
  ${mppTable}
  ${mppOrder ? p(mppOrder) : ""}
  ${h3("What you need")}
  ${p(`The ${code("mppx")} client signs a challenge it can meet and retries.`)}
  ${pre(`mppx: ${snipRow ? `${snipRow.method} ${snipRow.path}` : "a paid route"}`, mppSnippet)}
  ${h3("What the receipt looks like")}
  ${pre("a settled 200 over MPP", `HTTP/2 200
Payment-Receipt: eyJtZXRob2QiOiJ0ZW1wbyIsInJlZmVyZW5jZSI6IjB4…
# base64url JSON: {"method":"tempo","reference":"0x…","status":"success","timestamp":"2026-…"}`)}
  ${p(`${code("reference")} is the settlement transaction on the method's chain (for the ${code("evm")} method, the same transaction as an x402 receipt).`)}
  ${p(`<strong style="color:var(--ink);font-weight:700;">Charge and push.</strong> A Tempo <em>charge</em> credential is broadcast by this server only after the handler answers below 400, so a 4xx or 5xx on a Tempo charge is not charged. ${SETTLE_FIRST_SENTENCE} A Tempo <em>push</em> credential is a transfer your client already sent, finalized before the handler runs; if the answer fails or does not reach you, the amount is booked as owed to your wallet.`)}
  ${cardHtml}
`)}
${lnSection()}

${creditsOn ? "" : `${creditsSection()}\n\n`}${section("many", `
  ${eyebrow(`${num()} / MANY CALLS`)}
  ${h2("Many calls on one payment.")}
  ${p("At volume, one of these covers many calls and charges only the answers that succeed:")}
  ${manyCallsOptions({ credits: creditsOn }).map((r) => p(`<strong style="color:var(--ink);font-weight:700;">${esc(r.title)}.</strong> ${esc(r.text)} ${link(r.href, esc(r.label))}`)).join("\n  ")}
`)}

${walletPrices.length ? section("wallet-prices", `
  ${eyebrow(`${num()} / WALLET PRICES`)}
  ${h2("Lower prices for a wallet.")}
  ${walletPrices.map((line) => p(esc(line))).join("\n  ")}
`) : ""}

${aws ? section("aws", `
  ${eyebrow(`${num()} / AWS MARKETPLACE`)}
  ${h2(`${AWS_BILL_HEADING}.`)}
  ${p(`Agent402 tools are also sold in AWS Marketplace. An agent on Amazon Bedrock AgentCore pays per call in US dollars through AgentCore Payments with the AWS Billing connector, and the charges arrive on your AWS invoice beside your other AWS charges. No wallet and no stablecoin.`)}
  ${p(`No subscription is needed: your agent pays for each call as it makes it. Connect the AWS Billing connector in AgentCore Payments and call the tools under ${code("/aws/<tool>")}: the first answer is a 402 with one offer in US dollars, AgentCore Payments pays it, and the same request sent again gets the answer. The ${link(aws.guidePath, "setup guide")} lists every tool sold there with its price, a first call, billing and refunds.`)}
  <div style="display:flex;gap:var(--sp-3);flex-wrap:wrap;margin:0 0 var(--sp-4h);"><a class="btn btn-primary" id="hp-aws-guide" href="${esc(aws.guidePath)}">Setup guide</a><a class="btn btn-secondary" id="hp-aws-listing" href="${esc(aws.listingUrl)}" rel="noopener">View on AWS Marketplace</a></div>
  <p style="font-size:var(--fs-sm);line-height:1.55;color:var(--faint);max-width:var(--measure);margin:0;">${esc(AWS_MARK_NOTICE)}</p>
`) : ""}

${section("free", `
  ${eyebrow(`${num()} / FREE TIER`)}
  ${h2("No wallet: pay the pure-CPU tools with proof-of-work.")}
  ${p(`${freeCount ? `${freeCount} tools` : "The pure-CPU tools"} also accept a solved sha256 puzzle instead of money: ${esc(powCostPhrase())} at the current difficulty of ${POW_DIFFICULTY} bits. Each one is marked ${code("computePayable: true")} on ${link("/api/pricing", "/api/pricing")}, and the 402 of an eligible route names its challenge URL in ${code("X-Pow-Challenge")}.`)}
  ${pre("curl: challenge, solve, send", `curl -s "${baseUrl}/api/pow/challenge?slug=hash"
# { "challenge": "…", "difficulty": ${POW_DIFFICULTY}, "token": "…", "ttlSeconds": … }

# find an integer nonce so sha256("<challenge>:<nonce>") has at least
# <difficulty> leading zero bits, then send the TOKEN (not the challenge):
curl -X POST ${baseUrl}/api/hash \\
  -H 'Content-Type: application/json' \\
  -H "X-Pow-Solution: <token>:<nonce>" \\
  -d '{"text":"hello world"}'`)}
  ${pre("JavaScript: the same loop", `import { createHash } from "node:crypto";
const lz = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
const c = await (await fetch("${baseUrl}/api/pow/challenge?slug=hash")).json();
let n = 0;
while (lz(createHash("sha256").update(c.challenge + ":" + n).digest()) < c.difficulty) n++;
const res = await fetch("${baseUrl}/api/hash", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Pow-Solution": c.token + ":" + n },
  body: JSON.stringify({ text: "hello world" }),
});`)}
  ${p(`A solved call answers 200 with ${code("X-Pow-Accepted: true")}; a wrong or reused solution answers 402 with ${code("X-Pow-Error")} naming why. A challenge is single-use, scoped to one tool, and expires. The free tier is limited to ${esc(FREE_TIER_LIMITS_WORDS)}; past it, a 429 carries ${code("Retry-After")}, ${code("X-Pow-Limits")} and body fields ${code("limit")}, ${code("window")} and ${code("retryAfterSeconds")}. The buyer SDK solves it: ${code("new Agent402()")} with no fetch pays every eligible tool this way.`)}
  ${p(trialSentence({ code }))}
`)}

${section("mcp", `
  ${eyebrow(`${num()} / MCP`)}
  ${h2("From an MCP host, the payment rides underneath.")}
  ${p(`The hosted connector at ${code(`${baseUrl}/mcp`)} serves the free tier with no install and no wallet${connectorWires().names.length ? `, and makes the paid tools payable in the call over ${connectorWires().phrase}, from an MCP client that speaks it` : ""}. The npm server pays ${creditsOn ? "from a credits key bought by card, or " : ""}over x402 from a key you give it, with spend caps checked before any payment is signed.`)}
  ${pre("install lines", `# hosted, no wallet: the proof-of-work tools
claude mcp add --transport http -s user agent402 ${baseUrl}/mcp

${creditsOn ? `# npm server with a credits key bought by card: most paid tools, no wallet
${creditsKeyCommand()}

` : ""}# npm server with a funded EVM key: every paid tool over x402
# Use a new wallet holding only a few dollars of USDC. Never your main wallet.
# setup asks for the key once (hidden) and stores it in the OS keychain
${WALLET_SETUP_COMMAND}
${CLAUDE_CODE_ADD_COMMAND}${creditsOn ? "" : `

# a credits key${creditsKeyQualifier()} works there too
${creditsKeyCommand()}`}`)}
  ${p(`Every host's verified config block is in the ${link("/guides/agent-hosts", "agent-hosts guide")}.`)}
`)}

${section("failed", `
  ${eyebrow(`${num()} / WHEN A CALL FAILS`)}
  ${h2("What happens to the money, rail by rail.")}
  ${table(["rail", "a 4xx or 5xx", "a 200 not settled", "answer never arrived"], [
    row([tdMono("x402"), td("Not charged: the error cancels settlement before any facilitator call."), td("The result is withheld and you get a 402; nothing settled. A transfer that lands after a timed-out settle, a disconnect during settle, or a settle the facilitator answered as pending whose receipt was not read in time, is booked as a refund owed and repaid after on-chain proof."), td("Not charged while the hang-up budget holds (below); past it, the charge is booked as owed.")]),
    ...(gatewayOfferPublic() ? [row([tdMono("Gateway batched"), td("Not charged: the same settlement path as x402."), td("A 402 with Retry-After; resend the same payment to be served; a payment that settles and is never served is booked as owed."), td("Same budget rule as x402.")])] : []),
    row([tdMono("MPP evm"), td("Not charged: the same settlement path as x402."), td("Same as x402."), td("Same as x402.")]),
    row([tdMono("Tempo charge"), td(`Not charged: the credential is broadcast only after a response below 400. ${SETTLE_FIRST_SENTENCE}`), td("A 402 and nothing broadcast."), td("Same budget rule as x402.")]),
    row([tdMono("Tempo push"), td("The transfer was already on chain: the amount is booked as owed to you."), td("Booked as owed."), td("Booked as owed.")]),
    row([tdMono("card"), td("Nothing captured."), td("Nothing captured."), td("Same budget rule as x402.")]),
    row([tdMono("credits"), td("The hold is released; the balance is unchanged."), td("Not debited."), td("The hold is released while the budget holds; past it, the debit is booked as owed.")]),
    ...(aws ? [row([tdMono("AWS bill"), td(`An input refused before the run leaves the payment usable for a corrected request; a run that fails gives the payment back for another attempt while it is valid.`), td("Not applicable: AWS Marketplace takes the payment before the call."), td(`Reviewed, and an approved correction is a billing adjustment on your AWS invoice (${link(`${aws.guidePath}#refunds`, "details")}).`)])] : []),
    ...(ln ? [row([tdMono("Lightning"), td("Paid before the run: recorded as owed and repaid in sats on your claim."), td("Not applicable: the payment is final before the run."), td("Recorded as owed when you left before the first byte.")])] : []),
    row([tdMono("proof-of-work"), td("The solution is spent; fetch a new challenge."), td("Not applicable: nothing settles."), td("Fetch a new challenge.")]),
  ].join(""))}
  ${FAILED_CALL_SENTENCE ? p(FAILED_CALL_SENTENCE) : ""}
  <details class="hp-more"><summary>A hang-up before the first byte</summary>${p(`<strong style="color:var(--ink);font-weight:700;">The hang-up budget is bounded on purpose.</strong> A buyer whose connection closes before the first response byte is not settled while the service holds a forgiveness ticket for that request, priced at the charge, against a per-wallet, per-IP and service-wide budget that a paid success never refills. It never refuses service: once it is spent, the call settles as usual and the charge is booked as owed, repaid after on-chain proof. Routes whose effect outlives the answer (memory writes, attestations, purchases from outside sellers) never take a ticket.`, "margin:0;")}</details>
  <details class="hp-more"><summary>Retries with an Idempotency-Key</summary>${p(`<strong style="color:var(--ink);font-weight:700;">Retries.</strong> Send an ${code("Idempotency-Key")} header (or the x402 ${code("payment-identifier")} extension) and a repeat of the same credential, route and body within ${idemMinutes} minutes replays the settled 200 (answers up to ${esc(IDEM_MAX_BODY_LABEL)}) without a second settlement. On the x402 wallet path the key is bound to the exact signed authorization: a fresh signature is a fresh payment, so keep the signed request and resend it yourself, or use a credits key for the calls you retry. A request re-sent with the same signed EVM payment and no key is replayed the same way inside that window (${code("X-Replayed-Answer: 1")}); routes with a lasting effect and streamed calls are the exception.`, "margin:0;")}</details>
  ${p(`<strong style="color:var(--ink);font-weight:700;">Refunds.</strong> A charged-but-undelivered call is recorded as a debt with its settlement transaction as evidence and repaid by a capped job after review; the server never holds a spending key.`)}
`)}

${section("check", `
  ${eyebrow(`${num()} / WHERE TO CHECK`)}
  ${h2("Where to check.")}
  <ul class="ml-ticks" style="max-width:var(--measure);font-size:var(--fs-base);">
    <li>${link("/api/pricing", "/api/pricing")}: each route's price, networks and ${code("computePayable")}.</li>
    <li>${link("/.well-known/x402", "/.well-known/x402")}: the manifest of chains and MPP methods.</li>
    <li>${link("/x402-test", "/x402-test")}: why a client was refused on a real paid route.</li>
    <li>${link("/proof", "/proof")}: settled receipts beside their quotes.</li>
    <li>${link("/status", "/status")}: the paid path, measured from outside.</li>
    <li>${link("/revenue", "/revenue")}: every settlement on these rails.</li>
  </ul>
`)}

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  <div class="ml-cta-panel" style="background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-8) var(--sp-7);position:relative;overflow:hidden;border-radius:var(--radius);">
    <div style="position:relative;">
      ${h2("Make the first call.", true)}
      <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--on-panel-muted);margin:0 0 var(--sp-6);max-width:var(--measure);">Start on the free tier with no wallet, then fund a key on one chain and the same client pays 500+ tools.</p>
      <div style="display:flex;gap:var(--sp-3);flex-wrap:wrap;">
        <a class="btn btn-primary on-panel" href="/quickstart">Quickstart →</a>
        <a class="btn btn-secondary on-panel" href="/api/pricing">See every price</a>
      </div>
    </div>
  </div>
</section>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    alternates: markdownAlternate(baseUrl, "/how-to-pay"),
    activePath: "/how-to-pay",
    jsonLd: [orgLd, crumbs.ld, howToLd],
    extraCss,
    body,
  });
}
