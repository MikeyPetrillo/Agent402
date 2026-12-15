// /lightning: paying this server's own tools in bitcoin over Lightning, for a
// bitcoin holder or an agent builder paying in sats.
//
// The page reads the rail's switches (src/lightning-config.js): with every
// Lightning wire off, lightningPage() returns null and the route answers as
// any unknown path, the sitemap and /llms.txt leave it out, and /start names
// no Lightning line. With some wires on, it shows only those.
//
// Nothing is typed here that the rail decides: the floor is the rail's own
// setting (lightningMinPriceUsd), the example route's price is the catalog's,
// the paid-before-the-run sentence is LIGHTNING_CHARGE_NOTE (the home page's
// words), and each wire's 402 shape, client and refund claim come from
// src/lightning-pay-copy.js, whose clients scripts/test-lightning-pay-copy.js
// runs against a booted server.
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB, codeBlock } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { LIGHTNING_CHARGE_NOTE } from "./lightning-rail.js";
import { lightningFacts, lightningWireRows, lightningSnippets, lightningClaimSnippet, lightningNotOfferedPlain, lightningPageOffered, LIGHTNING_PAGE_PATH, LIGHTNING_DOCS_PATH, LIGHTNING_EXAMPLE_SLUG } from "./lightning-pay-copy.js";

export { LIGHTNING_PAGE_PATH, lightningPageOffered };
export const LIGHTNING_PAGE_TITLE = "Pay in bitcoin over Lightning";

const A = 'style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);"';
const P = (html) => `<p class="ml-measure" style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-3h);">${html}</p>`;
const H2 = (id, t) => `<h2 id="${esc(id)}" style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-3h);color:var(--ink);">${esc(t)}</h2>`;
const H3 = (t) => `<h3 style="font-family:var(--font-body);font-weight:600;font-size:var(--fs-lg);margin:var(--sp-5) 0 var(--sp-2);color:var(--ink);">${t}</h3>`;
const code = (t) => `<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);color:var(--ink);">${esc(t)}</code>`;
// Text with `code` marks, as src/lightning-pay-copy.js writes it.
const md = (t) => String(t).split("`").map((seg, i) => (i % 2 ? code(seg) : esc(seg))).join("");
const section = (inner) => `<section style="margin:0 0 var(--sp-8);">${inner}</section>`;

/** The example route ("GET /api/...") and its catalog entry, or ["", null]. */
function exampleOf(catalog) {
  for (const [route, d] of Object.entries(catalog || {})) if (d && d.slug === LIGHTNING_EXAMPLE_SLUG) return [route, d];
  return ["", null];
}

/** The /lightning page, or null while every Lightning wire is off. */
export function lightningPage(baseUrl, catalog = {}) {
  const ln = lightningFacts();
  if (!ln || !lightningPageOffered()) return null;
  const canonical = `${baseUrl}${LIGHTNING_PAGE_PATH}`;
  const description = `Pay Agent402's own tools in bitcoin, in sats, over Lightning: one invoice per call, from ${ln.floor} a call, paid before the tool runs.`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Lightning", LIGHTNING_PAGE_PATH]]);

  const [exampleRoute, example] = exampleOf(catalog);
  const rows = new Map(lightningWireRows().map((r) => [r.key, r]));
  const wireHtml = lightningSnippets(baseUrl).map((s) => {
    const w = ln.wires.find((x) => x.key === s.key);
    const r = rows.get(s.key);
    return `${H3(md(w ? w.name : s.label))}
      ${r ? P(md(`The 402 carries ${r.offer.replace(/^An /, "an ")} You send ${r.send}`)) : ""}
      ${codeBlock(s.code, { label: s.label, name: `the ${s.label} client` })}`;
  }).join("\n      ");

  const notOffered = lightningNotOfferedPlain().map((t) => `<li style="margin:0 0 var(--sp-1);">${esc(t)}</li>`).join("");

  const body = `
<div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  ${crumbs.nav}
  <h1 class="ml-h1-display">${esc(LIGHTNING_PAGE_TITLE)}</h1>
  <p class="ml-measure" style="color:var(--ink);font-size:var(--fs-lg);line-height:1.55;margin:0 0 var(--sp-3);">Our own tools take bitcoin, in sats, over Lightning: one invoice per call, paid from your Lightning wallet, with no signup.</p>
  <p class="ml-measure" data-ln-note style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:0 0 var(--sp-7);">${esc(LIGHTNING_CHARGE_NOTE)}</p>

  ${section(`${H2("what", "What it pays for")}
    ${P(`Our own tools priced <span data-ln-floor>${esc(ln.floor)}</span> or more. A 402 with no Lightning option means that call either does not take Lightning or could not get an invoice this time.`)}
    ${P("Lightning is not offered on:")}
    <ul class="ml-measure" style="margin:0 0 var(--sp-3h);padding-left:var(--sp-5);color:var(--muted);font-size:var(--fs-base);line-height:1.6;">${notOffered}</ul>
    ${P(esc(ln.missing))}`)}

  ${section(`${H2("pay", "How to pay")}
    ${P(md(ln.offer))}
    ${example ? P(`Each example pays ${code(exampleRoute)} at <span data-ln-price>${esc(example.price)}</span>.`) : ""}
      ${wireHtml}`)}

  ${section(`${H2("refunds", "When a run fails")}
    ${P(md(`${ln.owed} ${ln.claim}`))}
    ${codeBlock(lightningClaimSnippet(baseUrl), { label: "claim a refund, then read its status", name: "the refund claim" })}`)}

  ${section(`${H2("more", "More")}
    <ul class="ml-measure" style="margin:0;padding-left:var(--sp-5);color:var(--muted);font-size:var(--fs-base);line-height:1.8;">
      <li><a href="/pricing" ${A}>Pricing</a></li>
      <li><a href="${LIGHTNING_DOCS_PATH}" ${A}>Lightning in the docs</a></li>
      <li><a href="/how-to-pay#lightning" ${A}>How to pay, every rail</a></li>
      <li><a href="/start" ${A}>Start here</a></li>
    </ul>`)}
</div>
${ledgerFooterCompact()}`;
  const jsonLd = [crumbs.ld, { "@type": "WebPage", "@id": canonical, name: LIGHTNING_PAGE_TITLE, description, publisher: siteOrgRef(baseUrl) }];
  return ledgerShell({ title: `${LIGHTNING_PAGE_TITLE} - Agent402`, description, canonical, baseUrl, activePath: LIGHTNING_PAGE_PATH, jsonLd, body });
}
