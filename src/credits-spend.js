// The key holder's spend view: one page (/credits/spend) and the JSON behind
// it (GET /api/credits/spend) that show, for the credits key a person already
// holds, its balance, what it spent and holds today against its own limits,
// when they reset, its newest activity, and each connected app's day under
// its cap. Built for a phone: the person pastes the key once and the page
// sends it as the Authorization header; the key is never put in a URL, a
// cookie or browser storage, and the page keeps it only while it is open.
//
// Least privilege: the credential is the key itself, which can already spend
// the whole balance, and the answer is read from that key's own record only
// (no email, no other balance on the same account, no grant token or
// network). Read only: nothing here changes a balance, a limit or a grant;
// those stay on the email-signed balance page (/credits/account), linked
// only while credits are on sale (the page that serves it exists only then).
//
// Served whenever credits are configured, as GET /api/credits/balance is: a
// key already issued keeps spending while sales are off, so its holder can
// still see where it went. Copy that offers credits reads creditsSalesEnabled.
import { BAD_KEY_SLOW_DOWN } from "./wait-words.js";
import { readFileSync } from "node:fs";
import { ledgerShell, ledgerFooterCompact, breadcrumbNav, HOME_CRUMB } from "./ledger-chrome.js";
import { REPORTS_CSS } from "./human-reports-page.js";
import { ACCOUNT_PATH } from "./credits-account.js";
import { redactSecrets } from "./tools/redact.js";

export const SPEND_PATH = "/credits/spend";
export const SPEND_API = "/api/credits/spend";
/** Entries the view lists, newest first (the balance page's CSV keeps the rest). */
export const SPEND_ROWS = 50;
// A wallet (x402) payer's own history: the my-usage tool's page, keyed to the paying wallet.
export const WALLET_USAGE_PATH = "/tools/my-usage";

// Private to the one credential: never kept by a shared cache, and a cache
// that keys answers must key them on the Authorization header.
export function privateAnswer(res) {
  return res.set("Cache-Control", "private, no-store").set("Vary", "Authorization").set("X-Robots-Tag", "noindex, nofollow");
}

/** The key a request presents as `Authorization: Bearer a402_...`, or "". */
export function bearerKeyOf(req) {
  const auth = String(req.headers?.authorization || "");
  return /^Bearer a402_/.test(auth) ? auth.slice(7).trim() : "";
}

export const SPEND_CSS = `
  .sp-form{display:flex;flex-direction:column;gap:var(--sp-2);max-width:560px}
  .sp-form input{min-height:44px;width:100%;box-sizing:border-box;border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-family:var(--font-mono);font-size:var(--fs-md);padding:0 var(--sp-3)}
  .sp-actions{display:flex;flex-wrap:wrap;gap:var(--sp-2)}
  .sp-card+.sp-actions{margin-top:var(--sp-4h)}
  .sp-card{min-width:0;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);padding:var(--sp-4h);margin-top:var(--sp-4h)}
  .sp-card h2{font-weight:700;font-size:var(--fs-lg);line-height:1.3;margin:0 0 var(--sp-1);color:var(--ink)}
  .sp-amt{font-family:var(--font-mono);font-size:var(--fs-3xl);color:var(--ink);letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin:var(--sp-1) 0}
  .sp-meta{display:flex;flex-wrap:wrap;gap:var(--sp-1) var(--sp-4h);font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);font-variant-numeric:tabular-nums}
  .sp-meta>span{white-space:nowrap}
  .sp-grid{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--sp-1) var(--sp-4);font-size:var(--fs-md);color:var(--muted);margin:var(--sp-2) 0 0}
  .sp-grid dt{min-width:0}.sp-grid dd{margin:0;font-family:var(--font-mono);color:var(--ink);text-align:right;font-variant-numeric:tabular-nums}
  .sp-list{list-style:none;margin:var(--sp-2) 0 0;padding:0}
  .sp-list li{display:flex;justify-content:space-between;align-items:baseline;gap:var(--sp-3);padding:var(--sp-2) 0;border-top:1px solid var(--hairline);min-width:0}
  .sp-list li>div{min-width:0}
  .sp-what{font-size:var(--fs-md);color:var(--ink);overflow-wrap:anywhere}
  .sp-when{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint)}
  .sp-money{font-family:var(--font-mono);font-size:var(--fs-md);color:var(--ink);white-space:nowrap;font-variant-numeric:tabular-nums}
  .sp-note{font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin:var(--sp-2) 0 0;max-width:var(--measure)}
  .sp-msg{font-size:var(--fs-md);color:var(--bad);margin-top:var(--sp-2)}
  @media (max-width:600px){.sp-card{padding:var(--sp-4)}.sp-amt{font-size:var(--fs-2xl)}}
`;

/** The page. `salesOn` decides the one line that points at the balance page (which exists only then). */
export function creditsSpendPage(baseUrl, { salesOn = false } = {}) {
  const manage = salesOn
    ? `<p class="sp-note">To change a limit, add to the balance, disconnect an app or ask for the unspent balance back, <a href="${ACCOUNT_PATH}">sign in to your balance page</a> with your purchase email.</p>`
    : "";
  const body = `
<div class="wrap ml-col" style="padding-top:var(--head-top);">
  ${breadcrumbNav([HOME_CRUMB, ["Credits", "/credits"], ["Your spend", SPEND_PATH]])}
  <header class="page-head">
    <h1>Your credits spend</h1>
    <p class="lede">Paste your credits key to see its balance, what it spent today against its limits, when they reset, its latest activity and each connected app's day. This page only reads.</p>
  </header>
  <div id="spend" data-api="${SPEND_API}"></div>
  <template id="sp-form-tpl">
    <form class="sp-form" id="sp-form" novalidate autocomplete="off">
      <label class="flabel" for="sp-key">Credits key</label>
      <input id="sp-key" name="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="a402_..." aria-describedby="sp-err">
      <div class="sp-actions"><button class="btn btn-primary" type="submit">Show my spend</button></div>
      <div class="sp-msg" id="sp-err" role="alert" aria-live="polite"></div>
      <p class="sp-note">The key is sent only to this site, in a request header, and is kept only while this page is open: never in the address bar, a cookie or this browser's storage.</p>
    </form>
  </template>
  ${manage}
  <p class="sp-note" data-sp-wallet>Paying from a wallet over x402 instead? The <a href="${WALLET_USAGE_PATH}">my-usage</a> tool reads your wallet's own paid calls, receipts and refunds.</p>
  <noscript><div class="status"><h2>This page needs JavaScript</h2><p>The same view as JSON: <span style="font-family:var(--font-mono)">GET ${SPEND_API}</span> with <span style="font-family:var(--font-mono)">Authorization: Bearer a402_...</span>.</p></div></noscript>
</div>
${ledgerFooterCompact()}
<script src="${SPEND_PATH}/app.js"></script>`;
  return ledgerShell({
    title: "Your Agent402 credits spend",
    description: "See a credits key's balance, today's spend against its limits and when they reset, its latest activity and each connected app's day, from your phone.",
    canonical: `${baseUrl}${SPEND_PATH}`, baseUrl, activePath: "/credits", extraCss: REPORTS_CSS + SPEND_CSS, body, robots: "noindex, nofollow",
  });
}

/**
 * Mount the page, its script and the JSON.
 * @param {object} d
 * @param {object} d.credits        createCredits() (spendView, badKeyHeld, noteBadKey, badKeyRetryAfter)
 * @param {(keyId:string)=>Promise<Array>} [d.grantsForKey]  src/mcp-oauth.js grantsForKey, while the connector sign-in is on
 * @param {()=>boolean} d.salesOn   creditsSalesEnabled
 * @param {string} d.baseUrl
 */
export function mountCreditsSpend(app, { credits, grantsForKey = null, salesOn, baseUrl, categories = () => [], log = console.log }) {
  // The key's "May not buy" list by the labels the balance page ticks (src/credits-categories.js).
  const mayNotBuyOf = (view) => {
    const blocked = view?.balance?.limits?.blockedCategories;
    if (!Array.isArray(blocked) || !blocked.length) return [];
    const labels = new Map(categories().map((c) => [c.id, c.label]));
    return blocked.map((id) => String(labels.get(id) || id));
  };
  // Served only while credits are on sale (CREDITS_SALES, read per request):
  // otherwise each path falls through as if it did not exist (a 404), as the
  // changelog and /privacy say.
  const onSale = (_req, _res, next) => (salesOn() ? next() : next("route"));
  app.get(`${SPEND_PATH}/app.js`, onSale, (_req, res, next) => {
    let buf;
    try { buf = readFileSync(new URL("../assets/credits/spend.js", import.meta.url)); } catch { return next(); }
    res.set("Cache-Control", "public, max-age=300").type("application/javascript").send(buf);
  });
  app.get(SPEND_PATH, onSale, (_req, res) => {
    // The one line that points at the balance page follows the sales switch.
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow").type("html").send(creditsSpendPage(baseUrl, { salesOn: salesOn() }));
  });
  app.get(SPEND_API, onSale, async (req, res) => {
    privateAnswer(res);
    const key = bearerKeyOf(req);
    if (!key) return res.status(401).json({ error: "Send your credits key as Authorization: Bearer a402_..." });
    // A client held for failed lookups (src/credits.js) is limited only on
    // the keys it guesses: a valid key is always answered (a key holder
    // behind a shared address with a guesser still reads its own spend), and
    // an unknown one from a held client is answered 429, not 401, so the hold
    // also hides which guesses missed.
    const tooMany = () => { res.set("Retry-After", String(credits.badKeyRetryAfter(req.ip))); return res.status(429).json({ error: BAD_KEY_SLOW_DOWN, reason: "rate_limited" }); };
    let view = null;
    try { view = await credits.spendView(key, { limit: SPEND_ROWS, grantsOf: grantsForKey }); }
    catch (e) {
      log(`[credits] spend view failed: ${redactSecrets(String(e?.message || e)).slice(0, 200)}`);
      return res.status(503).json({ error: "Could not read the balance right now. Retry shortly." });
    }
    if (!view) {
      if (await credits.badKeyHeld(req.ip)) return tooMany();
      // Only failed lookups count toward the hold.
      credits.noteBadKey(req.ip);
      return res.status(401).json({ error: "Unknown credits key." });
    }
    res.json({ ...view, mayNotBuy: mayNotBuyOf(view), askAboveUsd: Number(view?.balance?.limits?.askAboveUsd) > 0 ? Number(view.balance.limits.askAboveUsd) : null, ...(salesOn() ? { manage: `${baseUrl}${ACCOUNT_PATH}` } : {}) });
  });
}
