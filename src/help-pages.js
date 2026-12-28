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
import { termsText } from "./terms.js";
import { sellerAdRefundItems } from "./seller-ads-copy.js";
import { creditsSalesEnabled } from "./credits-sales.js";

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
const section = (h, inner, links = [], id = "") => `
<section${id ? ` id="${esc(id)}"` : ""} style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) 0;">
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

/** How a card buyer asks for a refund, in the words of the button they press. */
const cardRefundLine = () => `Bought credits by card? <a href="/credits/account" style="color:var(--ink);">Sign in to your balance page</a> and press <strong>Refund the unspent balance</strong>.`;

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

/** Where the terms' passage on prepaid credits and their refunds starts, and
 *  the sentence that follows it (the daily purchase limit). */
const CREDITS_TERMS_FROM = "Prepaid credits are consumed as you call tools";
const CREDITS_TERMS_UNTIL = " One buyer may buy at most ";
/**
 * The terms of service's own sentences on prepaid credits and their refunds,
 * cut from the terms as text (src/terms.js termsText), word for word (the
 * space the removed markup leaves before a comma is closed): this
 * page types none of them. [] when the passage is not found, so the page
 * prints no credits section and never a paraphrase.
 */
export function creditsRefundSentences(baseUrl) {
  let text = "";
  try { text = termsText(baseUrl); } catch { return []; }
  const from = text.indexOf(CREDITS_TERMS_FROM);
  const until = from < 0 ? -1 : text.indexOf(CREDITS_TERMS_UNTIL, from);
  if (from < 0 || until < 0) return [];
  // A sentence ends at a period before a space and a capital letter.
  return text.slice(from, until).replace(/ ([,.;:])/g, "$1").split(/(?<=\.) (?=[A-Z])/).map((s) => s.trim()).filter(Boolean);
}

/**
 * @param {string} baseUrl
 * @param {object} doc  the refund terms document (refundTermsFullDocumentCached)
 * @param {{ answer?: string }} [opts]  a lookup's answer (refundAnswerHtml), shown above the form
 */
export function refundsPage(baseUrl, doc, { answer = "" } = {}) {
  const canonical = `${baseUrl}${REFUNDS_PATH}`;
  const title = "Refunds on Agent402";
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Refunds", REFUNDS_PATH]]);
  const description = "When a call is charged, when it is not, and how an amount owed back is repaid under the terms, with a lookup for one transaction.";
  const all = clausesBySection(doc);
  // Card payments first (credits, then reports), on-chain payments after.
  const isCard = (g) => g.section === "By card";
  const groups = [...all.filter(isCard), ...all.filter((g) => !isCard(g))];
  const creditLines = creditsRefundSentences(baseUrl);
  const paras = [];
  for (let i = 0; i < creditLines.length; i += 3) paras.push(creditLines.slice(i, i + 3).join(" "));
  const credits = creditLines.length ? section("Prepaid credits, bought by card", `
      <p style="${P}">The sentences below are the terms of service on prepaid credits and their refunds, word for word. To ask for an unspent balance back, sign in on your <a href="/credits/account" style="color:var(--ink);">balance page</a>.</p>
      <div data-quote="terms-credits">${paras.map((t) => `<p style="${P}">${esc(t)}</p>`).join("\n      ")}</div>`, [["/credits/account", "Your balance page"], ["/terms#refunds", "Terms of service"]], "credits") : "";
  const groupHtml = (g) => section(g.section, g.clauses.map((c) => `<p style="${P}" data-clause="${esc(String(c.id || ""))}">${proseHtml(c.text, esc)}</p>`).join("\n      "));
  const lookup = section("Check a payment", `
      <p style="${P}">For a payment made from a wallet: enter the settlement transaction of the payment to see whether an amount is recorded as owed back for it and whether it was repaid.</p>
      ${answer}<form class="hp-form" action="/refunds#lookup" method="POST">
        <label for="hp-tx">Transaction hash, signature or id</label>
        <input type="text" id="hp-tx" name="tx" autocomplete="off" spellcheck="false">
        <button type="submit" class="btn btn-secondary">Look it up</button>
      </form>`, [["/terms", "Terms of service"], [REFUND_TERMS_PATH, "These rules as data"], [SUPPORT_PATH, "Support"]], "lookup");
  // The advertising terms' own items, while ads are sold or a record of one is held.
  const adItems = sellerAdRefundItems(baseUrl);
  const ads = adItems.length ? section("Ads for your own service", `
      <p style="${P}">The paragraphs below are items of the <a href="/advertising-terms#outside-services" style="color:var(--ink);">advertising terms</a>, word for word.</p>
      <div data-quote="advertising-terms">${adItems.map((t) => `<p style="${P}">${t}</p>`).join("\n      ")}</div>`, [["/advertising-terms#outside-services", "Advertising terms"]], "ads") : "";
  // The plain way first; what the terms say, word for word, under it.
  const legal = `${esc(String(doc?.governs || "The terms of service govern."))} The paragraphs below are the refund clauses of the <a href="/terms" style="color:var(--ink);">terms of service</a>, word for word.`;
  const plain = creditsSalesEnabled() ? cardRefundLine() : "";
  const body = `${header(crumbs.nav, "Refunds.", plain || legal)}${plain ? section("What the terms say", `<p style="${P}">${legal}</p>`) : ""}
${credits}${groups.filter(isCard).map(groupHtml).join("")}
${lookup}
${groups.filter((g) => !isCard(g)).map(groupHtml).join("")}${ads}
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
    ...(creditsSalesEnabled() ? [["Bought by card?", `<p style="${P}">${cardRefundLine()} The same page shows what each balance paid for.</p>`, [["/credits/account", "Your balance page"]]]] : []),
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
