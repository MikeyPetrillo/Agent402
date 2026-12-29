// "Pay with your wallet" on a tool page: a person with a browser wallet pays
// one call at its exact price and reads the answer on the page. Off unless
// WALLET_PAY_BUTTON=on.
//
// This module only draws the control; assets/js/wallet-pay.js runs it, from
// this origin alone (no wallet library, no other host, so the content security
// policy is unchanged). Nothing about payment is decided here: the script reads
// the route's own 402, signs the line the person chose from it (EIP-3009, one
// payment, no allowance; Base USDC unless they pick another) in the person's
// wallet and sends the ordinary x402 request, so every gate a paying agent
// meets (regions, sanctions, limits, idempotency, refunds) is met the same way.
//
// What can be chosen under "Pay from" (walletPayRails): the route's own x402
// rails that are settled the way Base is. The 402 still decides: the script
// offers a row only when the challenge carries a plain `exact` accept for it
// whose asset and EIP-712 domain are the ones pinned here.
//
// Card comes first while credits are on sale: the card button stands above the
// wallet's and is the primary one, and the copy says a wallet is not needed.
//
// Offered only where a resend of the same payment is answered from the first
// answer (src/idempotency.js implicitReplayAllowed), because that is what a
// closed page or a lost connection is recovered with: never on a route bound
// to a wallet's identity, one whose effect outlives its answer, or one that
// buys from an outside seller. A tool that runs free in the page needs none.
// Nor on a tool whose run can outlast what the CDN waits for (it takes a
// payment there only as a job, src/cdn-sync-window.js), nor on one that takes
// a password or another secret, since the page keeps the input in the browser
// until the answer is read.
import { esc, jsSrc, codeBlock } from "./ledger-chrome.js";
import { defHasLastingEffect } from "./hangup-forgiveness.js";
import { paysThirdParty } from "./third-party-routes.js";
import { x402RailsFor } from "./rails.js";
import { freeModeServer } from "./next-step-copy.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { needsAsyncOrWait } from "./slow-sync-window.js";
import { cdnSyncMaxSeconds } from "./cdn-sync-window.js";
import { legalSwitchDate } from "./legal-switch-days.js";
import { EVM_TOKEN_DOMAINS } from "./evm-usdc-domain.js";
import { railDecimals } from "./rail-decimals.js";

const BASE_CAIP2 = "eip155:8453";

// The networks the control pays from: an EIP-3009 `exact` payment in a dollar
// token of 6 decimals whose settlement this server handles as it does Base's
// (a settle deadline and the on-chain read of a pending settle:
// src/settle-deadlines.js, src/pending-settle.js), so what the page says about
// a failed or unconfirmed payment is true on each. Left out, each for a path of
// its own the page's sentences were not written for: Robinhood Chain (its own
// settle path and relayer, src/robinhood-outage.js), Arc (a settlement can stay
// pending after the buyer is refused, src/circle-pending.js), Ink (no settle
// deadline), BNB Chain (18 decimals, a gated rail). Never a Permit2, batched or
// channel accept, and never a network that is not EVM.
// scripts/test-wallet-pay.js holds this list inside the settle-deadline table.
export const WALLET_PAY_NETWORKS = Object.freeze(["eip155:8453", "eip155:137", "eip155:42161", "eip155:143", "eip155:42220"]);

/** The rows of "Pay from" for `tool`: each of its x402 rails on a network
 *  above whose token's EIP-712 domain was read from the chain
 *  (src/evm-usdc-domain.js). The script signs under that domain only. */
export function walletPayRails(tool) {
  return x402RailsFor(tool).flatMap((r) => {
    if (!WALLET_PAY_NETWORKS.includes(r.caip2) || railDecimals(r.caip2) !== 6 || !Number.isInteger(r.chainId)) return [];
    const d = EVM_TOKEN_DOMAINS.find((x) => x.network === r.caip2 && x.symbol === r.asset);
    return d ? [{ network: r.caip2, chainId: r.chainId, name: r.name, symbol: r.asset, asset: d.asset, decimals: 6, domain: { name: d.name, version: d.version } }] : [];
  });
}

/** True only with WALLET_PAY_BUTTON=on (trimmed, any case). */
export const walletPayOn = (env = process.env) => String(env.WALLET_PAY_BUTTON || "").trim().toLowerCase() === "on";

// ---- the /privacy sentence --------------------------------------------------
// Printed only while the switch is on, under its own date and the day the
// switch was turned on (src/legal-switch-days.js). A change to its words moves
// this date (scripts/test-legal-dates.js pins the switched-on render).
export const WALLET_PAY_PRIVACY_DATE = "2026-12-30";
/** What the page keeps in the browser, as a sentence for /privacy, else "". */
export const walletPayPrivacySentence = (env = process.env) => (walletPayOn(env) && !freeModeServer(env) ? " If you pay for a call from your browser wallet on a tool page, your browser keeps that signed payment and the input you sent, so you can fetch the answer if the page closes. Both are removed once the answer is read or the call is refused. Without an answer they can be used for about ten minutes, or up to a day if the call failed after you were charged, and are removed when you next open a page with the button after that. After a charged failure you can also remove them yourself on that page. Your browser also keeps a random mark with the time of your last payment for that tool, so two open tabs do not both pay; it is removed the same way once it is ten minutes old. Your browser also keeps which wallet and network you last sent a payment from on a tool page, and when, so your next payment starts with them and can go straight to your wallet's approval; it is not used after 90 days, and is removed when you next open a page with the button after that." : "");
/** A rendered /privacy page, dated by that sentence while it prints. */
export function withWalletPayDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  return String(html).replace(/last updated (\d{4}-\d{2}-\d{2})\./, (m, own) => `last updated ${legalSwitchDate(own, "WALLET_PAY_BUTTON", { on: Boolean(walletPayPrivacySentence(env)), textDate: WALLET_PAY_PRIVACY_DATE, today })}.`);
}

/** An input whose name says it holds a secret. "token" alone is a coin here, and
 *  max_tokens a length, so only a token that grants access is read as one. */
export const secretField = (name) => /pass(?:word|wd|code|phrase)|secret|totp|\botp\b|api_?key|private_?key|mnemonic|seed_?phrase|credential|cookie|authorization|bearer|(?:access|auth|refresh|session|id)_?token/i.test(String(name));

/** Whether `tool`'s page offers the control on this server. */
export function walletPayOffered(tool, { computePayable = false, env = process.env } = {}) {
  if (!walletPayOn(env) || freeModeServer(env) || !tool || computePayable) return false;
  if (tool.identityBound || paysThirdParty(tool) || defHasLastingEffect(tool)) return false;
  if (Number(tool.asyncProfile?.maxSeconds) > cdnSyncMaxSeconds(env)) return false;
  const input = tool.discovery?.input;
  if ([...Object.keys(tool.discovery?.inputSchema?.properties || {}), ...Object.keys(input || {})].some(secretField)) return false;
  if (input != null && (typeof input !== "object" || Array.isArray(input))) return false;
  if (tool.discovery?.bodyType && tool.discovery.bodyType !== "json") return false;
  return walletPayRails(tool).some((r) => r.network === BASE_CAIP2);
}

/** An input's description, cut (when long) after a whole sentence, else a whole word. */
function helpText(text, max = 220) {
  const s = String(text).replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1), end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return end > 40 ? `${cut.slice(0, end)}.` : `${cut.slice(0, cut.lastIndexOf(" ")).replace(/[\s,;:-]+$/, "")}...`;
}

/** The tool's inputs as the script draws them, the published example filled in. */
export function walletPayFields(tool) {
  const schema = tool.discovery?.inputSchema || {};
  const input = tool.discovery?.input ?? {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const props = { ...Object.fromEntries(Object.keys(input).map((k) => [k, {}])), ...(schema.properties || {}) };
  return Object.entries(props).filter(([k]) => k !== "stream").map(([key, p]) => {
    const v = input[key];
    const types = [].concat(p?.type || (v === undefined ? "string" : Array.isArray(v) ? "array" : typeof v));
    const scalars = types.filter((t) => t !== "null");
    const type = scalars.length === 1 && ["string", "number", "integer", "boolean"].includes(scalars[0]) ? scalars[0] : "json";
    const choices = Array.isArray(p?.enum) && p.enum.length <= 60 && p.enum.every((x) => typeof x === "string") ? p.enum : null;
    return {
      key, type,
      ...(choices ? { choices } : {}),
      ...(required.has(key) ? { required: true } : {}),
      ...(p?.description ? { help: helpText(p.description) } : {}),
      ...(v === undefined ? {} : { value: v }),
    };
  });
}

/** The card line over the wallet's own form, and the shorter one a page whose
 *  body runs past its word budget says in its place (src/pages.js `tighter`). */
export const WALLET_PAY_CARD_LINE = `<p class="tp-sub">Pay by card with prepaid credits, from your AI app. No wallet needed.</p>`;
export const WALLET_PAY_CARD_LINE_SHORT = `<p class="tp-sub">Pay by card. No wallet needed.</p>`;
/** The heading over the wallet form's inputs, and its shorter form for such a page. */
export const WALLET_PAY_ASK = `<summary>What you ask the tool</summary>`;
export const WALLET_PAY_ASK_SHORT = `<summary>Your input</summary>`;

/** The control, hidden until the script shows it ("" where it is not offered).
 *  `embed`: the page's "Run it here" form on credits is above it
 *  (src/credits-run.js), so this draws no second form: the script puts the
 *  wallet's button beside the credits button and reads that form's input. */
export function walletPayHtml(tool, { computePayable = false, byCard = false, price = "", embed = false } = {}) {
  if (!walletPayOffered(tool, { computePayable })) return "";
  const prefer = tool.runSeconds && needsAsyncOrWait(tool.asyncProfile) ? `wait=${tool.runSeconds}` : "";
  const cfg = { slug: tool.slug, method: tool.method, path: tool.path, card: byCard || embed, ...(embed ? { embed: true } : {}), ...(prefer ? { prefer } : {}), fields: embed ? [] : walletPayFields(tool), pay: walletPayRails(tool) };
  const fixed = `<p class="tp-sub" data-wp-for hidden>Your payment is for this input, so it is fixed.</p>`;
  const startRow = `<p class="wp-row"><button type="${embed ? "button" : "submit"}" class="btn btn-secondary" data-wp-start>Pay ${esc(price)} with your wallet</button></p>`;
  // Opened by the wallet's button, so the block stays short until then.
  const panel = `<div class="wp-panel" data-wp-panel hidden>
    <h3 class="wp-h3" id="wp-pay-h">Pay with a wallet</h3>${embed ? `
    ${fixed}` : ""}
    <div class="wp-pay" role="group" aria-labelledby="wp-pay-h">
      <div class="wp-field"><label for="wp-wallet">Wallet</label><select id="wp-wallet" data-wp-wallet aria-describedby="wp-wallet-help"></select><p id="wp-wallet-help" data-wp-wallet-help></p></div>
      <div class="wp-field"><label for="wp-from">Pay from</label><select id="wp-from" data-wp-from aria-describedby="wp-from-help wp-sum"></select><p id="wp-from-help" data-wp-from-help hidden></p></div>
      <p class="wp-sum" id="wp-sum" data-wp-sum></p>
    </div>
    <div class="wp-confirm" data-wp-confirm hidden>
      <h3 tabindex="-1" data-wp-confirm-h>Check this payment</h3>
      <dl class="wp-facts">
        <div><dt>Price</dt><dd data-wp-amount></dd></div>
        <div><dt>Network</dt><dd data-wp-net>Base</dd></div>
        <div><dt>Token</dt><dd><span data-wp-sym>USDC</span> <code data-wp-asset></code></dd></div>
        <div><dt>Paid to</dt><dd><code data-wp-payto></code></dd></div>
      </dl>
      <p class="tp-sub">Your wallet signs one payment of exactly this amount. It gives no other permission to spend, and the network fee is paid for you.</p>
      <p class="tp-sub">On x402, a call that answers an error is not charged. ${esc(SETTLE_FIRST_SENTENCE)} <a href="/terms#refunds">Refund terms</a></p>
      <p class="wp-row"><button type="button" class="btn btn-secondary" data-wp-sign></button> <button type="button" class="btn btn-secondary" data-wp-cancel>Cancel</button></p>
    </div>
  </div>`;
  const rest = `<p class="tp-run-status wp-status" role="status" aria-live="polite" data-wp-status></p>
  <p class="wp-row" data-wp-again-row hidden><button type="button" class="btn btn-secondary" data-wp-again></button> <button type="button" class="btn btn-secondary" data-wp-forget hidden></button></p>
  <p class="tp-sub" data-wp-keep hidden><strong>Copy or save your answer now.</strong> It goes when you reload or leave.</p>
  <div data-wp-media hidden></div>
  ${codeBlock("", { name: "the answer" }).replace('<div class="ml-code"', '<div class="ml-code" data-wp-out hidden')}
  <details class="wp-receipt" data-wp-receipt hidden><summary>Signed receipt</summary>
    <p class="tp-sub">Our signed proof of what was asked, answered and paid. <a href="/guides/verify-signed-receipts">Check a receipt</a>, free.</p>
    ${codeBlock("", { name: "the receipt", wrap: true })}
  </details>`;
  if (embed) return `<div class="wp" id="pay-here" data-wallet-pay="${esc(JSON.stringify(cfg))}" hidden>
  ${startRow}
  ${panel}
  ${rest}
</div>`;
  return `<section class="wp" id="pay-here" data-wallet-pay="${esc(JSON.stringify(cfg))}" aria-labelledby="wp-h" hidden>
  <h2 class="tp-h2" id="wp-h">Run it here</h2>
  ${byCard ? `${WALLET_PAY_CARD_LINE}
  <p class="wp-row"><a class="btn btn-primary" href="/credits">Pay by card</a></p>` : ""}
  <form class="wp-form" data-wp-form novalidate>
    <details class="wp-inputs" data-wp-inputs data-wp-ask>${WALLET_PAY_ASK}${fixed}<div data-wp-fields></div></details>
    ${startRow}
  </form>
  ${panel}
  ${rest}
</section>`;
}

export const walletPayScript = (html) => (html ? `<script src="${jsSrc("wallet-pay.js")}" defer></script>` : "");

export const WALLET_PAY_CSS = `
  .wp[hidden], .wp [hidden] { display:none; }
  .wp-row { margin:var(--sp-3) 0; display:flex; flex-wrap:wrap; gap:var(--sp-3); }
  .wp-form { max-width:var(--measure); }
  .wp-inputs { border:1px solid var(--hairline); border-radius:var(--radius); background:var(--card); padding:var(--sp-3) var(--sp-4); }
  .wp-receipt { max-width:var(--measure); margin:var(--sp-3) 0; }
  .wp-receipt summary { cursor:pointer; padding:var(--sp-3) 0; color:var(--ink); }
  .wp-field [readonly], .wp-field select:disabled { background:var(--card); color:var(--ink); opacity:1; }
  .wp-inputs summary { cursor:pointer; font-weight:600; color:var(--ink); }
  .wp-field { margin:var(--sp-3h) 0 0; }
  .wp-field label { display:block; font-family:var(--font-mono); font-size:var(--fs-sm); font-weight:600; color:var(--ink); margin:0 0 var(--sp-1); }
  .wp-field input, .wp-field select, .wp-field textarea { width:100%; box-sizing:border-box; min-height:44px; padding:var(--sp-2) var(--sp-3); font-family:var(--font-body); font-size:var(--fs-base); color:var(--ink); background:var(--paper); border:1px solid var(--control); border-radius:var(--radius); }
  .wp-field textarea { min-height:88px; font-family:var(--font-mono); font-size:var(--fs-sm); resize:vertical; }
  .wp-field [aria-invalid="true"] { border-color:var(--bad); }
  .wp-field p { margin:var(--sp-1) 0 0; font-size:var(--fs-sm); line-height:1.5; color:var(--muted); }
  .wp-confirm { max-width:var(--measure); box-sizing:border-box; border:1px solid var(--control); border-radius:var(--radius); background:var(--card); padding:var(--sp-4h); margin:var(--sp-4) 0; }
  .wp-confirm h3 { margin:0 0 var(--sp-3); font-size:var(--fs-lg); font-weight:600; color:var(--ink); }
  .wp-facts { margin:0 0 var(--sp-3h); }
  .wp-facts > div { display:grid; grid-template-columns:88px minmax(0,1fr); gap:var(--sp-3); padding:var(--sp-2) 0; border-bottom:1px solid var(--hairline); }
  .wp-facts dt { color:var(--muted); font-size:var(--fs-sm); }
  .wp-facts dd { margin:0; color:var(--ink); overflow-wrap:anywhere; }
  .wp-facts code { font-size:var(--fs-xs); }
  .wp-h3 { margin:var(--sp-4) 0 var(--sp-2); font-size:var(--fs-lg); font-weight:600; color:var(--ink); }
  .wp-pay { border:1px solid var(--hairline); border-radius:var(--radius); background:var(--card); padding:0 var(--sp-4) var(--sp-3); }
  .wp-pay .wp-field label { font-family:var(--font-body); font-size:var(--fs-base); }
  .wp-pay .wp-field select:disabled { color:var(--ink); opacity:1; }
  .wp-panel { max-width:var(--measure); }
  .cx-box > .wp-h3:first-child { margin-top:0; }
  .cx-box .wp-row { margin:var(--sp-3) 0; }
  .cx-box .wp-sum { margin:var(--sp-3h) 0 0; font-size:var(--fs-base); color:var(--ink); }
  .cx-box .wp-confirm { padding:var(--sp-3h); }
  .wp-pay option:disabled { color:var(--muted); }
  .wp-sum { margin:var(--sp-3h) 0 0; font-weight:600; color:var(--ink); line-height:1.5; }
  .wp .wp-status { color:var(--ink); font-size:var(--fs-base); max-width:var(--measure); line-height:1.55; }
  .wp .ml-code pre { max-height:28em; overflow:auto; }
  .wp .ml-code pre.err { color:var(--on-panel-bad); }
  .wp [data-wp-media] img { max-width:100%; height:auto; border:1px solid var(--hairline); border-radius:var(--radius); }
  `;
