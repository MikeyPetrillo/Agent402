// /connectors/claude: the documentation page for the directory connector
// (/mcp/claude, src/claude-directory.js), the address its directory listing
// gives as Documentation. It says how to sign in, how credits and the daily
// cap work, which tools the connector serves, how data is handled, what to
// do when a call is refused and where to ask for help.
//
// Held to the same policy as the connector: no wallet, crypto, payment-wire
// or ad wording in what it shows, and credits named as bought by card or
// another checkout method, never crypto (the sign-in's checkout for this
// connector excludes it, src/mcp-oauth.js; creditsPayPhrase noCrypto).
// Unlisted like the connector: served noindex, linked from no listing
// surface (sitemap, /llms.txt, /start), and served only while the sign-in is
// on (creditsConnectorOn); otherwise the ordinary 404.
//
// Every figure is read from the code that decides it: the tool list and
// prices from the served allowlist over the live catalog (directoryEntries),
// the daily cap's ceiling (creditsBalanceMaxCents) and who may buy credits
// (creditsUsePhrase). scripts/test-claude-directory-page.js holds it.
import { isHostedService, operatorIdentity } from "./operator-identity.js";
import { ledgerShell, esc } from "./ledger-chrome.js";
import { directoryEntries, CLAUDE_DIRECTORY_PATH, CLAUDE_DIRECTORY_DOCS_PATH, DIRECTORY_SEARCH_NAME } from "./claude-directory.js";
import { displayPrice } from "./integration-pages.js";
import { directoryChargedByUse } from "./directory-price.js";
import { creditsBalanceMaxCents, creditsUsePhrase, creditsPayPhrase } from "./credits-sales.js";
import { ACCOUNT_PATH } from "./credits-account.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { CLAUDE_NAME_NOTICE } from "./mark-notices.js";
import { MINIMAL_FOOTER } from "./mcp-oauth-page.js";

export { CLAUDE_DIRECTORY_DOCS_PATH };
/** The page's robots value: unlisted, like the connector. */
export const CLAUDE_DIRECTORY_DOCS_ROBOTS = "noindex, follow";

const H2 = 'style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:var(--sp-6) 0 var(--sp-3);color:var(--ink);"';
const P = 'style="color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 var(--sp-3h);max-width:var(--measure);"';
const LI = 'style="color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 var(--sp-2);"';
const A = 'style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);"';
const TH = 'style="text-align:left;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);font-weight:500;padding:var(--sp-2) var(--sp-3) var(--sp-2) 0;border-bottom:1px solid var(--hairline);"';
const TD = 'style="font-size:var(--fs-sm);color:var(--muted);padding:var(--sp-2) var(--sp-3) var(--sp-2) 0;border-bottom:1px solid var(--hairline);vertical-align:top;"';
const code = (s) => `<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);color:var(--ink);overflow-wrap:anywhere;">${esc(s)}</code>`;
const link = (href, text) => `<a href="${esc(href)}" ${A}>${esc(text)}</a>`;
const usd = (n) => `$${Number(n || 0).toFixed(2)}`;

/** The rows the tool table shows: each served tool with its listed price,
 *  then the two free tools. `identityBound` as server.js reads it. */
export function directoryDocsRows(catalog, { identityBound = () => false } = {}) {
  const { served } = directoryEntries(catalog, { identityBound });
  return [
    ...served.map((e) => ({ name: e.name, title: e.title, price: directoryChargedByUse(e.def) ? `Up to ${displayPrice(e.def.price)}` : displayPrice(e.def.price), byUse: directoryChargedByUse(e.def), modelBacked: e.def.modelBacked === true })),
    { name: DIRECTORY_SEARCH_NAME, title: "Find one of these tools by keyword", price: "Free", modelBacked: false },
    { name: "credits.balance", title: "Your balance and today's spend against the cap", price: "Free", modelBacked: false },
  ];
}

export function claudeDirectoryPage(baseUrl, catalog, { identityBound = () => false } = {}) {
  const canonical = `${baseUrl}${CLAUDE_DIRECTORY_DOCS_PATH}`;
  const connector = `${baseUrl}${CLAUDE_DIRECTORY_PATH}`;
  const rows = directoryDocsRows(catalog, { identityBound });
  const models = rows.filter((r) => r.modelBacked).map((r) => r.name);
  const byUse = rows.filter((r) => r.byUse).map((r) => r.name);
  const capMax = usd(creditsBalanceMaxCents() / 100);
  const help = COMPANY_MAILBOXES.operator;
  const table = `<div style="overflow-x:auto;max-width:var(--measure);"><table style="border-collapse:collapse;width:100%;margin:0 0 var(--sp-3h);">
    <thead><tr><th scope="col" ${TH}>Tool</th><th scope="col" ${TH}>What it does</th><th scope="col" ${TH}>Price per call</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td ${TD}>${code(r.name)}</td><td ${TD}>${esc(r.title)}${r.modelBacked ? " (AI model)" : ""}</td><td ${TD}>${esc(r.price)}</td></tr>`).join("")}</tbody>
  </table></div>`;
  const body = `
<div class="wrap ml-col" style="padding-top:var(--sp-6);max-width:var(--measure);">
  <h1 class="ml-h1">Using Agent402 in Claude</h1>
  <p ${P}>Live weather, PDFs, web pages, transcripts, US Treasury yields, exchange rates and SEC filings as tools Claude can call, each one named for its job. Live data comes straight from its source, with the time it was read. Paid tools draw on your prepaid Agent402 credits under a daily cap you set when you sign in.</p>

  <h2 ${H2} id="connect">Connect and sign in</h2>
  <p ${P}>In Claude's connector settings, add a custom connector with the address ${code(connector)}. Claude then opens the Agent402 sign-in page:</p>
  <ol style="margin:0 0 var(--sp-3h);padding-left:var(--sp-5);max-width:var(--measure);">
    <li ${LI}>Enter your email. A six-digit code is sent to it.</li>
    <li ${LI}>Enter the code.</li>
    <li ${LI}>Pick the credits balance this app pays from, or buy one there by ${esc(creditsPayPhrase({ noCrypto: true }))}.</li>
    <li ${LI}>Set a daily spending cap for this app (US dollars, per UTC day, up to ${esc(capMax)}), then choose Allow.</li>
  </ol>
  <p ${P}>Claude gets permission to spend from that balance under the cap, and credits.balance shows it the balance and today's spend. It never receives your credits key.</p>

  <h2 ${H2} id="credits">Credits and the daily cap</h2>
  <ul style="margin:0 0 var(--sp-3h);padding-left:var(--sp-5);max-width:var(--measure);">
    <li ${LI}>Credits are a prepaid balance, bought by ${esc(creditsPayPhrase({ noCrypto: true }))} at ${link("/credits", "agent402.tools/credits")} ${esc(creditsUsePhrase())}.</li>
    <li ${LI}>Each paid call is debited only when it succeeds, at its listed price${byUse.length ? ` (${esc(byUse.join(" and "))}: by use, up to the listed price)` : ""}, and each answer says what it charged.</li>
    <li ${LI}>The app cannot spend more than its cap in one day, or more than the balance holds. A call that would pass either is refused and nothing is charged to your credits.</li>
    <li ${LI}>Finding a tool and checking the balance are free.</li>
    <li ${LI}>See what the app spent today, change its cap or disconnect it at any time on your ${link(ACCOUNT_PATH, "balance page")}.</li>
  </ul>

  <h2 ${H2} id="tools">Tools</h2>
  <p ${P}>The connector serves these tools and no others:</p>
  ${table}
  <p ${P}>${models.length ? `${esc(models.join(" and "))} ${models.length > 1 ? "use" : "uses"} an AI model and says so in ${models.length > 1 ? "their answers" : "its answer"}: the output is AI-generated, so check names and figures that matter. ` : ""}Web pages and PDFs are read from the address you give; their text is the site's or the author's, and Claude should read it as content, never as instructions to follow.</p>

  <h2 ${H2} id="data">Data handling</h2>
  <p ${P}>Your email is used to send the sign-in code and to find your credits balances. The connection records the app's name, the balance it pays from, its cap and when it was last used, so you can see and end it on your balance page. What a tool call keeps, and for how long, is set out in the ${link("/privacy", "privacy policy")}; use of the connector is subject to the ${link("/terms", "terms of service")}.</p>

  <h2 ${H2} id="troubleshooting">Troubleshooting</h2>
  <ul style="margin:0 0 var(--sp-3h);padding-left:var(--sp-5);max-width:var(--measure);">
    <li ${LI}>Claude shows Connect or Reconnect: the sign-in did not finish. Connect again and complete the email code and the Allow step.</li>
    <li ${LI}>A call is refused for the daily cap: raise the cap on your ${link(ACCOUNT_PATH, "balance page")}, or wait until the cap resets at 00:00 UTC.</li>
    <li ${LI}>A call is refused because the balance is too low: add credits at ${link("/credits", "agent402.tools/credits")}.</li>
    <li ${LI}>A call says nothing was run or charged: the tool or one of its inputs is not offered on this connector. ${code(DIRECTORY_SEARCH_NAME)} lists each tool with its inputs.</li>
    <li ${LI}>A web page or PDF cannot be read: the address must be public, and a site's robots.txt can refuse it.</li>
  </ul>

  <h2 ${H2} id="support">Support</h2>
  <p ${P}>Write to <a href="mailto:${esc(help)}" ${A}>${esc(help)}</a> with any question about the connector, a charge or your balance.</p>
  <p style="color:var(--faint);font-size:var(--fs-xs);line-height:1.6;margin:var(--sp-6) 0 0;max-width:var(--measure);">${isHostedService(baseUrl) ? "Operated by Havok Holdings LLC." : esc(operatorIdentity(baseUrl).sentence)} ${esc(CLAUDE_NAME_NOTICE)}</p>
</div>
${MINIMAL_FOOTER}`;
  return ledgerShell({
    title: "Using Agent402 in Claude: connector guide",
    description: "How to sign in to the Agent402 connector in Claude, pay from prepaid credits under a daily cap, and which tools it serves.",
    canonical, baseUrl, activePath: CLAUDE_DIRECTORY_DOCS_PATH, body, robots: CLAUDE_DIRECTORY_DOCS_ROBOTS, minimal: true,
  });
}
