// The pages a server that is NOT the hosted service shows in place of the
// hosted company's own: its terms, privacy notice, data processing addendum,
// company page, security policy and trust page. Those documents are the
// hosted company's agreements and statements about its own service. A server
// run by someone else keeps each route alive and says, in a few lines, that
// the matter is set by this server's operator, links what the operator has
// published (OPERATOR_TERMS_URL, OPERATOR_PRIVACY_URL, the contact and
// security addresses) and links the software's license.
//
// src/operator-identity.js decides which server is which; the hosted service
// never reaches this module's pages.
import { REFUND_TERMS_PATH } from "./refund-terms-path.js";
import { ledgerShell, ledgerFooterCompact, esc, safeHref } from "./ledger-chrome.js";
import { REPO_URL } from "./repo-link.js";
import { operatorIdentity, HOSTED_ORIGIN, SOFTWARE_NAME, SOFTWARE_LICENSE_URL } from "./operator-identity.js";

const HOSTED_HOST = new URL(HOSTED_ORIGIN).host;
const TRADEMARK_POLICY_URL = `${REPO_URL}/blob/main/TRADEMARKS.md`;
const SOFTWARE_SECURITY_URL = `${REPO_URL}/security/policy`;

const P = (html) => `<p style="font-size:var(--fs-md);line-height:1.6;color:var(--ink);max-width:var(--measure);margin:0 0 var(--sp-4);">${html}</p>`;
const H2 = (id, text) => `<h2 id="${id}" style="font-size:var(--fs-xl);margin:var(--sp-6) 0 var(--sp-3);">${esc(text)}</h2>`;
const ext = (href, text) => `<a href="${safeHref(href)}" rel="noopener">${esc(text)}</a>`;

function contactLine(who) {
  if (who.contactEmail) return `Contact the operator at <a href="mailto:${esc(who.contactEmail)}">${esc(who.contactEmail)}</a>.`;
  return "The operator has published no contact address on this server.";
}
function softwareBlock() {
  return `${H2("software", "The software")}
${P(`This server runs the open source ${esc(SOFTWARE_NAME)} software, licensed under ${ext(SOFTWARE_LICENSE_URL, "AGPL-3.0-or-later")}. The source is at ${ext(REPO_URL, "the project repository")}. This server is not the hosted service at ${esc(HOSTED_HOST)}, and that service's publisher does not run it, review it or answer for it.`)}`;
}
function trademarkBlock() {
  return `${H2("trademarks", "Trademarks")}
${P(`${esc(SOFTWARE_NAME)} and its logo are marks of the software's publisher, used here to name the software this server runs. The ${ext(TRADEMARK_POLICY_URL, "trademark policy")} says what a copy of the software may call itself. Other product and company names belong to their owners.`)}`;
}

const KINDS = {
  terms: {
    path: "/terms", title: "Terms of service", lead: (who) => `The terms for using this server are set by its operator. ${esc(who.sentence)}`,
    body: (who) => `${who.termsUrl ? P(`Read the operator's terms: ${ext(who.termsUrl, who.termsUrl)}.`) : P("The operator has not published terms for this server. Ask the operator for them before you rely on it for paid work.")}
${P(contactLine(who))}
${P(`The terms published at ${esc(HOSTED_HOST)} cover that hosted service only. They are not this server's terms.`)}
${softwareBlock()}
${trademarkBlock()}`,
  },
  privacy: {
    path: "/privacy", title: "Privacy", lead: (who) => `What this server does with data is decided by its operator. ${esc(who.sentence)}`,
    body: (who) => `${who.privacyUrl ? P(`Read the operator's privacy notice: ${ext(who.privacyUrl, who.privacyUrl)}.`) : P("The operator has not published a privacy notice for this server. Ask the operator what is stored, for how long and who it is shared with.")}
${P(contactLine(who))}
${P(`The software can store call statistics, memory namespaces a caller writes, payment records and server logs on the operator's own infrastructure, and it sends a request to an outside service when a tool's job is to call one. Which of those are switched on here is the operator's choice.`)}
${P(`The privacy notice published at ${esc(HOSTED_HOST)} covers that hosted service only.`)}
${softwareBlock()}`,
  },
  dpa: {
    path: "/dpa", title: "Data processing", lead: (who) => `A data processing agreement for this server is a matter between you and its operator. ${esc(who.sentence)}`,
    body: (who) => `${P(contactLine(who))}
${who.privacyUrl ? P(`The operator's privacy notice: ${ext(who.privacyUrl, who.privacyUrl)}.`) : ""}
${P(`The addendum published at ${esc(HOSTED_HOST)} covers that hosted service only.`)}
${softwareBlock()}`,
  },
  company: {
    path: "/company", title: "Who runs this server", lead: (who) => esc(who.sentence),
    body: (who) => `${who.legalEntity ? P(`Legal entity: ${esc(who.legalEntity)}.`) : ""}
${H2("contact", "Contact")}
${P(contactLine(who))}
${who.security ? P(`Security reports: ${who.security.kind === "email" ? `<a href="mailto:${esc(who.security.value)}">${esc(who.security.value)}</a>` : ext(who.security.value, who.security.value)}.`) : ""}
${P(`<a href="/terms">Terms</a> and <a href="/privacy">privacy</a> are set by the operator. The receiving wallets are listed in <a href="/.well-known/x402">/.well-known/x402</a>.`)}
${softwareBlock()}
${trademarkBlock()}`,
  },
  security: {
    path: "/security", title: "Security", lead: (who) => `Security for this server is its operator's responsibility. ${esc(who.sentence)}`,
    body: (who) => `${who.security
      ? P(`Report a vulnerability in this server to ${who.security.kind === "email" ? `<a href="mailto:${esc(who.security.value)}">${esc(who.security.value)}</a>` : ext(who.security.value, who.security.value)}. The same contact is in <a href="/.well-known/security.txt">/.well-known/security.txt</a>.`)
      : P("The operator has published no security contact for this server.")}
${P(`A flaw in the software itself, which would affect other servers too, can be reported under ${ext(SOFTWARE_SECURITY_URL, "the software's security policy")}.`)}
${softwareBlock()}`,
  },
  trust: {
    path: "/trust", title: "Trust", lead: (who) => `Where this server keeps data, who it shares it with and how it is backed up are decided by its operator. ${esc(who.sentence)}`,
    body: (who) => `${P(contactLine(who))}
${P(`Machine-readable facts about this server are published by the software: <a href="/.well-known/x402">the payment manifest</a>, <a href="/api/reliability">the reliability report</a> and <a href="/status">the status page</a>.`)}
${softwareBlock()}`,
  },
  // The hosted service's press kit and its page of outside listings describe
  // that service. The paths stay served (the site's own links and sitemap name
  // them), and say whose they are.
  press: {
    path: "/press", title: "Press", lead: (who) => `Press questions about this server go to its operator. ${esc(who.sentence)}`,
    body: (who) => `${P(contactLine(who))}
${softwareBlock()}
${trademarkBlock()}`,
  },
  listed: {
    path: "/listed", title: "Listings", lead: (who) => `Where this server is listed is up to its operator, who has published no listings here. ${esc(who.sentence)}`,
    body: (who) => `${P(contactLine(who))}
${softwareBlock()}`,
  },
  refunds: {
    path: "/refunds", title: "Refunds", lead: (who) => `Refunds for payments made to this server are set by its operator. ${esc(who.sentence)}`,
    body: (who, { answer = "" } = {}) => `${who.refundUrl ? P(`Read the operator's refund policy: ${ext(who.refundUrl, who.refundUrl)}.`) : P("The operator has not published a refund policy for this server. Ask the operator for it before you rely on it for paid work.")}
${P(contactLine(who))}
${P(`What the software itself does with a payment when a call fails (when a call is charged, and what is recorded as owed back) is published as data: <a href="${REFUND_TERMS_PATH}">${REFUND_TERMS_PATH}</a>.`)}
${H2("lookup", "Check a payment")}
${P("For a payment made from a wallet: enter the settlement transaction to see whether an amount is recorded as owed back for it and whether it was repaid.")}
${answer}<form action="/refunds#lookup" method="POST" style="margin:0 0 var(--sp-5);"><label for="op-tx" style="display:block;margin:0 0 var(--sp-2);">Transaction hash, signature or id</label><input type="text" id="op-tx" name="tx" autocomplete="off" spellcheck="false" style="width:100%;max-width:var(--measure);margin:0 0 var(--sp-3);"><button type="submit" class="btn btn-secondary">Look it up</button></form>
${P(`The refund clauses published at ${esc(HOSTED_HOST)} cover that hosted service only.`)}
${softwareBlock()}`,
  },
  accessibility: {
    path: "/accessibility", title: "Accessibility", lead: (who) => `Accessibility of this server is its operator's responsibility. ${esc(who.sentence)}`,
    body: (who) => `${P(`If something on this site does not work for you, tell the operator the page address and what happened. ${contactLine(who)}`)}
${P("The software's pages are written for the Web Content Accessibility Guidelines (WCAG) 2.2, level AA. The operator of this server may have changed them.")}
${softwareBlock()}`,
  },
  // A chain page's address on a server that does not take payment there.
  chain: {
    path: "", title: "Network not accepted here", lead: (who, o) => `This server does not accept payment on ${esc(o.name)}. ${esc(who.sentence)}`,
    body: (who) => `${P(`The networks this server does accept are listed in <a href="/.well-known/x402">/.well-known/x402</a> and on <a href="/how-to-pay">how to pay</a>.`)}
${P(contactLine(who))}
${softwareBlock()}`,
  },
};

export const OPERATOR_NOTICE_KINDS = Object.freeze(Object.keys(KINDS));

/** The page a non-hosted server serves at one of the routes above. */
export function operatorNoticePage(baseUrl, kind, opts = {}) {
  const k = KINDS[kind];
  if (!k) throw new Error(`unknown operator notice page: ${kind}`);
  const who = operatorIdentity(baseUrl);
  const path = opts.path || k.path;
  // The shell supplies the page's one <main>; a header and a section are the
  // two blocks the reveal-on-scroll script looks for.
  const col = "max-width:1180px;margin:0 auto;padding-left:var(--sp-6);padding-right:var(--sp-6);";
  const body = `<header style="${col}padding-top:var(--sp-7);">
  <h1 class="ml-h1-display">${esc(k.title)}</h1>
  <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);">${k.lead(who, opts)}</p>
</header>
<section style="${col}padding-bottom:var(--sp-8);">
  ${k.body(who, opts)}
</section>
${ledgerFooterCompact()}`;
  return ledgerShell({
    title: `${k.title} - ${who.siteName || "self-hosted server"}`,
    description: `${k.title} for this server are set by its operator. ${who.sentence}`,
    canonical: `${baseUrl}${path}`, baseUrl, activePath: path, robots: "noindex, follow", body,
  });
}
