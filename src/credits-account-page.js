// The credits balance page (/credits/account) and its small notices: the
// sign-in form is drawn here, and the page's script (assets/credits/account.js) replaces it with the
// signed-in view (a purchase, balances, history by tool, top-up, limits, CSV, refund, new key, revoke)
// when the session cookie is good. Served only while credits are on sale
// (src/credits-account.js). External JS (the site CSP drops inline script),
// served from the page's own path so it too exists only while sales are on.
import { newsletterFormHtml, newsletterScript } from "./newsletter-form.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbNav, HOME_CRUMB } from "./ledger-chrome.js";
import { REPORTS_CSS } from "./human-reports-page.js";
import { ACCOUNT_PATH } from "./credits-account.js";
import { signInLifeWords, lowBalanceRuleWords } from "./credits-figures.js";
import { startTemplate, START_CSS } from "./credits-start.js";
import { CREDITS_RUN_CSS, backToToolHtml } from "./credits-run.js";
import { creditsPersonalUsOn, personalUseNote } from "./credits-sales.js";
export { balanceName } from "./credits-balance-name.js";

export const ACCOUNT_CSS = `
  .acct-bal{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--sp-4h);margin-top:var(--sp-2)}
  .acct-card{min-width:0;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);padding:var(--sp-5)}
  .acct-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--sp-2) var(--sp-4h)}
  .acct-id{font-family:var(--font-mono);font-size:var(--fs-xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);white-space:nowrap}
  .acct-amt{font-family:var(--font-mono);font-size:var(--fs-3xl);color:var(--ink);letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin:var(--sp-1) 0 var(--sp-0h)}
  .acct-meta{display:flex;flex-wrap:wrap;gap:var(--sp-1) var(--sp-4h);font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);font-variant-numeric:tabular-nums}
  .acct-meta>span{white-space:nowrap}
  .acct-calls{font-size:var(--fs-md);line-height:1.5;color:var(--muted);margin:var(--sp-0h) 0 var(--sp-2);max-width:var(--measure)}
  .acct-state{font-size:var(--fs-sm);font-weight:500;white-space:nowrap}.acct-state.ok{color:var(--ok)}.acct-state.warn{color:var(--warn)}.acct-state.off{color:var(--faint)}
  .acct-row{display:flex;flex-wrap:wrap;align-items:flex-end;gap:var(--sp-2);margin-top:var(--sp-4h)}
  .acct-row input{min-height:40px;width:9em;border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-family:var(--font-mono);font-size:var(--fs-md);padding:0 var(--sp-2)}
  .acct-row select{min-height:40px;border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-family:var(--font-body);font-size:var(--fs-md);padding:0 var(--sp-2)}
  .acct-row label{display:flex;flex-direction:column;gap:var(--sp-1);font-size:var(--fs-sm);font-weight:500;color:var(--ink)}
  .acct-row label{min-width:0;max-width:100%}.acct-row select{max-width:100%}
  .acct-limits{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:end}.acct-limits input{width:100%;box-sizing:border-box}
  @media (max-width:600px){.acct-limits{grid-template-columns:minmax(0,1fr)}}
  .acct-ask{border-top:1px solid var(--control);padding-top:var(--sp-2);margin-top:var(--sp-2)}.acct-ask p{margin:0 0 var(--sp-1)}
  .acct-ask-input{overflow-wrap:anywhere;color:var(--muted)}.acct-ask-ends{font-size:var(--fs-sm);color:var(--muted);align-self:center}
  .acct-block{border:0;padding:0;margin:var(--sp-4h) 0 0;min-width:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(15em,1fr));gap:var(--sp-1) var(--sp-4)}
  .acct-block legend{padding:0;font-size:var(--fs-sm);font-weight:500;color:var(--ink)}.acct-block p{grid-column:1/-1;margin:0 0 var(--sp-1)}
  .acct-check{display:flex!important;flex-direction:row!important;align-items:center;gap:var(--sp-2);min-height:24px;font-weight:400!important;color:var(--muted)!important}
  .acct-section{margin-top:var(--sp-5)}#app,.acct-section>.acct-card,#app>.acct-card{margin-top:var(--sp-3)}
  .acct-section h3{font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-1);color:var(--ink)}
  .acct-section h2,.acct-name{font-weight:700;font-size:var(--fs-lg);line-height:1.3;margin:0 0 var(--sp-1);color:var(--ink)}
  .acct-section p{font-size:var(--fs-md);line-height:1.55;color:var(--muted);margin:var(--sp-1) 0 0;max-width:var(--measure)}
  .acct-section ul{font-size:var(--fs-md);line-height:1.55;color:var(--muted);margin:var(--sp-2) 0 0;padding-left:var(--sp-5);max-width:var(--measure)}
  .acct-key{font-family:var(--font-mono);font-size:var(--fs-sm);background:var(--panel);color:var(--on-panel);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);overflow-wrap:anywhere;user-select:all;margin:var(--sp-3) 0 0}
  .acct-now{margin:0 0 var(--sp-4h)}.acct-now[hidden]{display:none}
  .acct-now p{margin:0}
  .acct-now-k{font-size:var(--fs-sm);font-weight:500;color:var(--muted)}
  .acct-now .acct-now-amt{font-family:var(--font-mono);font-size:var(--fs-3xl);line-height:1.2;color:var(--ink);letter-spacing:-.02em;font-variant-numeric:tabular-nums}
  .acct-now-of{font-size:var(--fs-md);line-height:1.5;color:var(--muted);max-width:var(--measure)}
  .acct-note{margin:0 0 var(--sp-3);padding:var(--sp-3) var(--sp-4);border:1px solid var(--hairline);border-left:3px solid var(--accent);border-radius:var(--radius);background:var(--card);font-size:var(--fs-md);line-height:1.5;color:var(--ink);max-width:var(--measure)}
  .acct-note:focus{outline:none}
  .acct-activity td:last-child,.acct-activity th:last-child{text-align:right;white-space:nowrap}
  /* The room held while the page loads is let go once the short sign-in form is drawn. */
  @media screen{#app[data-api]:has(#acct-signin-form){min-height:0}}
  .acct-card>.acct-section:first-child{margin-top:0}
  .acct-msg{font-size:var(--fs-md);line-height:1.5;color:var(--muted);margin-top:var(--sp-2);min-height:0}
  .acct-msg.bad{color:var(--bad)}
  .acct-signin{max-width:520px}
  .acct-signin form{margin-top:var(--sp-1)}
  @media (max-width:600px){.acct-card{padding:var(--sp-4h)}.acct-amt{font-size:var(--fs-2xl)}
    /* An entry is two lines on a phone: what it was and its amount, then the day and the tool. */
    .acct-activity{display:block;min-width:0}.acct-activity thead{display:none}.acct-activity tbody{display:block}
    .acct-activity tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0 var(--sp-3);padding:var(--sp-2) var(--sp-3);border-bottom:1px solid var(--hairline)}
    .acct-activity td{display:block;border:0;padding:0;min-width:0;overflow-wrap:anywhere}
    .acct-activity td:nth-child(1){grid-area:2/1;color:var(--muted)}.acct-activity td:nth-child(2){grid-area:1/1}
    .acct-activity td:nth-child(3){grid-area:3/1}.acct-activity td:nth-child(3):empty{display:none}.acct-activity td:nth-child(4){grid-area:1/2}
  }
`;

const shell = ({ title, description, body, baseUrl }) => ledgerShell({
  title, description, canonical: `${baseUrl}${ACCOUNT_PATH}`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS + ACCOUNT_CSS + START_CSS + CREDITS_RUN_CSS, body, robots: "noindex, nofollow",
});

/** The balance page. `packs` are the packs on sale now ({ id, usd }) and
 *  `payPhrase` how they are paid (creditsPayPhrase): a pack link's heading
 *  names a price only for a pack in that list. */
export function creditsAccountPage(baseUrl, { packs = [], payPhrase = "card", start = [], tool = null, categories = [] } = {}) {
  const listed = JSON.stringify((Array.isArray(packs) ? packs : []).filter((p) => p && typeof p.id === "string" && Number.isFinite(p.usd)).map((p) => ({ id: p.id, usd: p.usd })));
  const body = `
<div class="wrap ml-col" style="padding-top:var(--head-top);">
  ${breadcrumbNav([HOME_CRUMB, ["Credits", "/credits"], ["Your balance", ACCOUNT_PATH]])}
  <header class="page-head">
    <h1>Your credits balance</h1>
    <p class="lede">Buy credits, see what each balance holds and what it paid for, add to it, set its spending limits, download its history, combine two into one, ask for the unspent balance back, or issue a new key. Sign in by email; no key is needed.</p>${backToToolHtml(tool)}
  </header>
  <div id="app" data-api="${ACCOUNT_PATH}" data-packs="${esc(listed)}" data-categories="${esc(JSON.stringify((Array.isArray(categories) ? categories : []).map((c) => ({ id: String(c.id), label: String(c.label) }))))}" data-pay="${esc(String(payPhrase || "card").replace(" (USDC)", ""))}"><div class="status"><h2><span class="spin"></span>Loading your balance</h2><p>One moment.</p></div></div>
  ${startTemplate(start)}
  <template id="acct-signin">
    <section class="acct-signin">
      <div class="pcard">
        <div class="k">Sign in by email</div>
        <form id="acct-signin-form" novalidate>
          <label class="flabel" for="in-email">Email</label>
          <div class="field"><input id="in-email" name="email" type="email" autocomplete="email" placeholder="e.g. you@company.com" aria-describedby="err-email"></div>
          <button class="btn btn-primary" type="submit">Email me a sign-in code</button>
          <div class="err" id="err-email" aria-live="polite"></div>
        </form>
        <p class="note">We email you a six-digit code: no password to remember. The code works once, for ${signInLifeWords()}. After you sign in you pay at checkout, then use your credits from this page, your AI app or your own code.</p>${creditsPersonalUsOn() ? `
        <p class="note" id="acct-personal"><strong>Buying for yourself?</strong> ${personalUseNote()}</p>` : ""}
      </div>
    </section>
  </template>
  <template id="acct-code">
    <section class="acct-signin">
      <div class="pcard">
        <div class="k">Enter your code</div>
        <p class="acct-msg" id="code-sent" aria-live="polite"></p>
        <form id="acct-code-form" novalidate>
          <label class="flabel" for="in-code">Six-digit code</label>
          <div class="field"><input id="in-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="7" pattern="[0-9 ]*" aria-describedby="err-code"></div>
          <button class="btn btn-primary" type="submit">Sign in</button>
          <div class="err" id="err-code" aria-live="polite"></div>
        </form>
        <p class="note"><button class="btn btn-secondary btn-sm" type="button" id="code-restart">Use another email or send a new code</button></p>
      </div>
    </section>
  </template>
  <p class="note" id="acct-request-tool">Missing a tool? Your agent can ask for it with the free <span style="font-family:var(--font-mono)">demand.request</span> tool on the connector at <span style="font-family:var(--font-mono);overflow-wrap:anywhere;">${esc(baseUrl)}/mcp</span>.</p>
  <noscript><div class="status"><h2>This page needs JavaScript</h2><p>Your key keeps working without it: <span style="font-family:var(--font-mono)">GET /api/credits/balance</span> with the key reads the balance.</p></div></noscript>${newsletterFormHtml({ source: "balance", box: true })}${newsletterScript()}
</div>
${ledgerFooterCompact({ newsletter: false })}
${start.length ? `<script src="/js/credits-run.js"></script><script src="/js/credits-start.js"></script>` : ""}<script src="${ACCOUNT_PATH}/app.js"></script>`;
  return shell({ title: "Your Agent402 credits balance", description: "Sign in by email to buy prepaid credits, see each balance and its history, add to it, set spending limits, export a CSV, ask for the unspent balance back, or issue a new key.", body, baseUrl });
}

/** The page the email's sign-in link opens: one button spends the token (a mail scanner's fetch does not). */
export function creditsVerifyPage(baseUrl, token) {
  const body = `
<div class="wrap ml-col" style="padding-top:var(--sp-6);">
  <div class="status">
    <h2>Sign in to your balance</h2>
    <p>This link works once. Press the button to sign in on this device.</p>
    <form method="post" action="${ACCOUNT_PATH}/verify" style="margin-top:var(--sp-4h)">
      <input type="hidden" name="t" value="${esc(token)}">
      <button class="btn btn-primary" type="submit">Sign in</button>
    </form>
  </div>
</div>
${ledgerFooterCompact()}`;
  return shell({ title: "Sign in to your Agent402 credits balance", description: "Sign in to your prepaid credits balance.", body, baseUrl });
}

export function creditsNoticePage(baseUrl, title, html) {
  const body = `
<div class="wrap ml-col" style="padding-top:var(--sp-6);">
  <div class="status"><h2>${esc(title)}</h2>${html}</div>
</div>
${ledgerFooterCompact()}`;
  return shell({ title: `${title} - Agent402 credits`, description: "Agent402 prepaid credits.", body, baseUrl });
}

export function creditsNoticeOffPage(baseUrl, keyId, k) {
  const body = `
<div class="wrap ml-col" style="padding-top:var(--sp-6);">
  <div class="status">
    <h2>Stop low-balance emails</h2>
    <p>We email you once each time the balance on key <span style="font-family:var(--font-mono)">${esc(keyId)}</span> drops under ${lowBalanceRuleWords()}. Receipts and sign-in links still arrive.</p>
    <form method="post" action="/credits/low-balance/off" style="margin-top:var(--sp-4h)">
      <input type="hidden" name="key" value="${esc(keyId)}"><input type="hidden" name="k" value="${esc(k)}"><input type="hidden" name="confirm" value="1">
      <button class="btn btn-primary" type="submit">Stop these emails</button>
    </form>
  </div>
</div>
${ledgerFooterCompact()}`;
  return shell({ title: "Stop low-balance emails - Agent402 credits", description: "Turn off the low-balance email for a prepaid credits balance.", body, baseUrl });
}
