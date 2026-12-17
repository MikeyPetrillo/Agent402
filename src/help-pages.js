// /refunds and /support - the pages a person looks for when a call was
// charged or something does not work.
//
// /refunds prints no rule of its own: every paragraph is a clause of the
// terms of service as the refund terms document serves it
// (src/refund-terms-doc.js `clauses`, the same text /terms prints), grouped
// under the document's own section names, beside a lookup of one transaction
// (GET /api/refunds). The terms govern; the page says so in the document's
// words. /support lists where each kind of question is answered and links
// surfaces that exist.
import { siteOrgRef } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { COMPANY_MAILBOXES } from "./company.js";
import { REFUND_TERMS_PATH } from "./refund-terms-path.js";
import { REPO_URL, repoUrl } from "./repo-link.js";
import { proseHtml } from "./prose-html.js";

export const REFUNDS_PATH = "/refunds";
export const SUPPORT_PATH = "/support";

const P = `font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-3h);`;
const LINK = `font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--control);padding-bottom:var(--sp-0h);`;
const header = (crumbNav, h1, lede) => `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbNav}
    <h1 class="ml-h1-display" style="max-width:var(--measure);">${esc(h1)}</h1>
    <p style="${P}margin:0;">${lede}</p>
  </div>
</header>`;
const section = (h, inner, links = []) => `
<section style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) 0;">
  <div style="display:grid;grid-template-columns:260px 1fr;gap:var(--sp-6);padding-bottom:var(--sp-7);border-bottom:1px solid var(--hairline);" class="hp-2col">
    <h2 style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);font-weight:700;margin:var(--sp-1) 0 0;">${esc(h)}</h2>
    <div>
      ${inner}
      ${links.length ? `<div class="ml-taprow" style="display:flex;gap:var(--sp-4h);flex-wrap:wrap;">${links.map(([href, label]) => `<a href="${esc(href)}" style="${LINK}">${esc(label)}</a>`).join("")}</div>` : ""}
    </div>
  </div>
</section>`;
const HELP_CSS = `@media (max-width:900px){.hp-2col{grid-template-columns:minmax(0,1fr)!important}}
.hp-form{display:flex;gap:var(--sp-2);flex-wrap:wrap;max-width:var(--measure);margin:0 0 var(--sp-3h);}
.hp-form input{flex:1 1 320px;min-width:0;font-family:var(--font-mono);font-size:var(--fs-sm);padding:var(--sp-2) var(--sp-3);border:1px solid var(--control);background:var(--card);color:var(--ink);}
.hp-form label{flex:1 0 100%;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);}`;

/** The clauses of a refund terms document grouped by their section, in the
 *  order the document gives them. */
export function clausesBySection(doc) {
  const groups = [];
  for (const c of Array.isArray(doc?.clauses) ? doc.clauses : []) {
    if (!c || typeof c.text !== "string" || !c.text.trim()) continue;
    const name = String(c.section || "Refunds");
    let g = groups.find((x) => x.section === name);
    if (!g) groups.push((g = { section: name, clauses: [] }));
    g.clauses.push(c);
  }
  return groups;
}

/**
 * @param {string} baseUrl
 * @param {object} doc  the refund terms document (refundTermsFullDocumentCached)
 */
export function refundsPage(baseUrl, doc) {
  const canonical = `${baseUrl}${REFUNDS_PATH}`;
  const title = "Refunds on Agent402";
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Refunds", REFUNDS_PATH]]);
  const description = "When a call is charged, when it is not, and how an amount owed back is repaid under the terms, with a lookup for one transaction.";
  const groups = clausesBySection(doc);
  const lookup = section("Check a payment", `
      <p style="${P}">Enter the settlement transaction of a payment to see whether an amount is recorded as owed back for it and whether it was repaid. The answer is JSON.</p>
      <form class="hp-form" action="/api/refunds" method="GET">
        <label for="hp-tx">Transaction hash, signature or id</label>
        <input type="text" id="hp-tx" name="tx" required autocomplete="off" spellcheck="false">
        <button type="submit" class="btn btn-secondary">Look it up</button>
      </form>`, [["/terms", "Terms of service"], [REFUND_TERMS_PATH, "These rules as data"], [SUPPORT_PATH, "Support"]]);
  const body = `${header(crumbs.nav, "Refunds.", `${esc(String(doc?.governs || "The terms of service govern."))} The paragraphs below are the refund clauses of the <a href="/terms" style="color:var(--ink);">terms of service</a>, word for word.`)}
${lookup}
${groups.map((g) => section(g.section, g.clauses.map((c) => `<p style="${P}" data-clause="${esc(String(c.id || ""))}">${proseHtml(c.text, esc)}</p>`).join("\n      "))).join("")}
${ledgerFooterCompact()}`;
  const jsonLd = [crumbs.ld, { "@type": "WebPage", "@id": canonical, name: title, description, publisher: siteOrgRef(baseUrl) }];
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "__none__", extraCss: HELP_CSS, jsonLd, body });
}

export function supportPage(baseUrl) {
  const canonical = `${baseUrl}${SUPPORT_PATH}`;
  const title = "Support for Agent402";
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Support", SUPPORT_PATH]]);
  const description = "Where to get help with Agent402: service status, a payment or refund lookup, setup guides, security reports and the help address.";
  const mail = (a) => `<a href="mailto:${esc(a)}" style="color:var(--ink);">${esc(a)}</a>`;
  const rows = [
    ["Is the service up?", `<p style="${P}">The status page shows uptime as measured from outside production.</p>`, [["/status", "Status"], ["/api/gateway-status", "Status words"]]],
    ["A payment or a refund", `<p style="${P}">The refunds page has the rules and a lookup for one transaction: it shows whether an amount is recorded as owed back and whether it was repaid.</p>`, [[REFUNDS_PATH, "Refunds"], ["/terms", "Terms of service"]]],
    ["A paid call was refused", `<p style="${P}">The payment check page diagnoses a refused payment. The how to pay page lists every way to pay and what each one needs.</p>`, [["/x402-test", "Payment check"], ["/how-to-pay", "How to pay"]]],
    ["Setting up", `<p style="${P}">The quickstart makes a first call in a minute; the docs cover the connector, the SDK and self-hosting; the FAQ answers the common questions.</p>`, [["/quickstart", "Quickstart"], ["/docs", "Docs"], ["/faq", "FAQ"]]],
    ["A bug or a request", `<p style="${P}">Open an issue on GitHub, where fixes and their history are public.</p>`, [[repoUrl("issues"), "Issues"], [REPO_URL, "Source"]]],
    ["A security report", `<p style="${P}">Use a private advisory on GitHub, or email ${mail(COMPANY_MAILBOXES.security)}. The security page has the scope and what to expect.</p>`, [["/security", "Security"]]],
    ["Anything else", `<p style="${P}">Email ${mail(COMPANY_MAILBOXES.operator)} for support, billing, legal and abuse reports. The company page lists every contact.</p>`, [["/company#contact", "Contact"]]],
  ];
  const body = `${header(crumbs.nav, "Support.", "Where each kind of question is answered, and how to reach us.")}
${rows.map(([h, inner, links]) => section(h, inner, links)).join("")}
${ledgerFooterCompact()}`;
  const jsonLd = [crumbs.ld, { "@type": "ContactPage", "@id": canonical, name: title, description, publisher: siteOrgRef(baseUrl) }];
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "__none__", extraCss: HELP_CSS, jsonLd, body });
}
