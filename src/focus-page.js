// The shape the three one-product pages share (/ai-chat, /images-and-video,
// /markets): one sentence on what it sells, the live prices, one call to copy,
// the few tools it covers, what a failed call costs, and the way to everything
// else. Each page has a document of its own at <path>/openapi.json: the
// catalog's OpenAPI operations for these tools alone.
//
// Prices, names, routes and example inputs are read from the catalog, never
// typed. A group names its tools by slug, and a slug the catalog does not serve
// is left out.
import { maxOf, minOf } from "./spread-safe.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { failedCallFootnote } from "./settlement-footnote.js";
import { toolList, toolLine, priceWords, displayPrice } from "./pages.js";
import { siteOrgRef } from "./site-org.js";
import { CARD_CONNECT_HEADING } from "./card-connect-steps.js";

/** The three product pages, in the order each links the others. */
export const FOCUS_LINKS = Object.freeze([
  Object.freeze({ path: "/ai-chat", label: "AI chat" }),
  Object.freeze({ path: "/images-and-video", label: "Images and video" }),
  Object.freeze({ path: "/markets", label: "Blockchain data" }),
]);

/** Where a product page's own OpenAPI document is served. */
export const focusDocPath = (path) => `${path}/openapi.json`;

const usdOf = (price) => Number(String(price ?? "").replace(/[^0-9.]/g, "")) || 0;
const usd = (n) => displayPrice(`$${n.toFixed(4)}`);

/** The tools of `groups` this catalog serves, in page order. */
export function focusTools(catalog, groups) {
  const bySlug = new Map(toolList(catalog || {}).filter((t) => t.slug).map((t) => [t.slug, t]));
  return groups.flatMap((g) => g.slugs).map((s) => bySlug.get(s)).filter(Boolean);
}

/** { lo, hi }: the lowest and highest list price among `tools`, in words. */
export function priceSpan(tools) {
  const nums = tools.map((t) => usdOf(t.price)).filter((n) => n > 0);
  return nums.length ? { lo: usd(minOf(nums)), hi: usd(maxOf(nums)) } : { lo: "", hi: "" };
}

/** One tool's call as a command; with no payment it answers the 402 quote. */
export function quoteCurl(baseUrl, tool, input = tool.discovery?.input ?? {}) {
  return `curl -i -X POST ${baseUrl}${tool.path} \\\n  -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(input)}'`;
}

/** The same call paid from a wallet, with the buyer SDK. Whole: it runs as
 *  printed once AGENT_KEY is set. */
export function paidCallSnippet(baseUrl, tool, input = tool.discovery?.input ?? {}) {
  const home = baseUrl === "https://agent402.tools" ? "" : `baseUrl: "${baseUrl}", `;
  return `// npm install agent402-client @x402/fetch @x402/core @x402/evm viem
import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const wallet = new x402Client();
registerExactEvmScheme(wallet, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const a = new Agent402({ ${home}fetch: wrapFetchWithPayment(fetch, wallet), x402Client: wallet });

console.log(await a.call("${tool.slug}", ${JSON.stringify(input)}));`;
}

/** The catalog's OpenAPI document cut to one product: its own operations, its
 *  own title and description, and a link back to the page and the whole
 *  document. `spec` was built from those tools alone (server.js openapiSubset). */
export function focusSpec(spec, { baseUrl, path, title, description, routes }) {
  const own = new Set(routes.map((r) => r.split(" ")[1]));
  // The MPP start-here mark is an order over the whole catalog; a part has none.
  const unmarked = ({ "x-mpp-flagship": _mark, ...op }) => op;
  const paths = Object.fromEntries(Object.entries(spec.paths).filter(([p]) => own.has(p))
    .map(([p, ops]) => [p, Object.fromEntries(Object.entries(ops).map(([m, op]) => [m, unmarked(op)]))]));
  const used = new Set(Object.values(paths).flatMap((ops) => Object.values(ops)).flatMap((op) => op?.tags || []));
  const { "x-skill-packs": _packs, "x-mpp-flagship": _flagship, ...rest } = spec;
  return {
    ...rest,
    info: { ...spec.info, title, description, "x-subset": { product: path.slice(1), page: `${baseUrl}${path}`, operations: routes.length, full: `${baseUrl}/openapi-full.json` } },
    "x-service-info": { ...spec["x-service-info"], docs: { ...spec["x-service-info"]?.docs, homepage: `${baseUrl}${path}`, apiReference: `${baseUrl}${focusDocPath(path)}` } },
    tags: (spec.tags || []).filter((t) => used.has(t.name)),
    paths,
  };
}

const CSS = `
.mk-card:hover{border-color:var(--accent)}
.mk-card .mk-name{font-family:var(--font-mono);font-size:var(--fs-sm);font-weight:700;margin:0 0 var(--sp-1);display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 var(--sp-2)}
.mk-card .mk-name>span:first-child{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mk-card .mk-name .mk-price{flex-shrink:0}
.mk-names{display:block;list-style:none;padding:0;margin:0}
.mk-names li{display:inline-block;white-space:nowrap;margin:0 var(--sp-5) var(--sp-2) 0;font-family:var(--font-mono);font-size:var(--fs-sm)}
.mk-names a{display:inline-block;min-height:24px;line-height:24px;color:var(--ink);text-decoration:underline;text-decoration-color:var(--accent);text-underline-offset:3px;border-bottom:0}
.mk-price{color:var(--accent);font-weight:700;white-space:nowrap}
.mk-card p{font-size:var(--fs-md);line-height:1.5;color:var(--muted);margin:0}
.mk-hero{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--sp-6);align-items:start}
.mk-lede{font-size:var(--fs-lg);line-height:1.55;color:var(--ink);margin:0 0 var(--sp-3h)}
.mk-acts{display:flex;flex-wrap:wrap;gap:var(--sp-3);margin:0 0 var(--sp-4)}
.mk-h{font-weight:700;font-size:var(--fs-xl);line-height:1.2;letter-spacing:-.02em;margin:0 0 var(--sp-3);color:var(--ink)}
.mk-text{font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4);max-width:var(--measure)}
.mk-text a{color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent)}
.mk-sec{max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) 0}
.mk-sec>h2{font-weight:700;font-size:var(--fs-2xl);line-height:1.1;letter-spacing:-.02em;margin:0 0 var(--sp-3h);color:var(--ink)}
.mk-hero .ml-code-wrap>pre{overflow-wrap:anywhere}
@media (max-width:900px){.mk-hero{grid-template-columns:minmax(0,1fr)}}
@media (max-width:600px){.mk-sec{padding-left:var(--sp-4);padding-right:var(--sp-4)}}
`;

/**
 * One product page.
 *   path, crumb    where it lives and its name in the trail
 *   title, description, h1, lede   the page's words (plain text)
 *   notes          more lead paragraphs, as HTML
 *   groups         [{ id, h, slugs, names }]; a group with `names` is a row of
 *                  links, name and price, with no card
 *   first          the slug the copy-paste calls use, with `input` as its body
 *                  (its published example when left out)
 *   failure        more sentences for "If a call fails" (plain text)
 *   foot           a line under the first call (HTML)
 *   more           [href, label] the panel's second link
 *   guide          [href, label] a guide on the page's subject, linked under its own title
 *   card           the card path (src/card-connect-steps.js cardConnect) while
 *                  it is offered: its button and steps lead the page, and the
 *                  calls from code, paid from a wallet, follow the tools
 *   callNotes      more paragraphs beside the calls from code, as HTML (`card` only)
 */
export function focusPage(baseUrl, catalog, { path, crumb, title, description, h1, lede, notes = [], groups, first, input, failure = "", foot = "", more, card: connect = null, callNotes = [], guide = null }) {
  const canonical = `${baseUrl}${path}`;
  const tools = focusTools(catalog, groups);
  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const hero = bySlug.get(first) || tools[0] || null;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, [crumb, path]]);
  const pageLd = { "@type": "CollectionPage", "@id": `${canonical}#page`, name: title, url: canonical, description, isPartOf: { "@id": `${baseUrl}/#website` }, publisher: siteOrgRef(baseUrl), mainEntity: { "@id": `${canonical}#list` } };
  const listLd = { "@type": "ItemList", "@id": `${canonical}#list`, name: title, itemListElement: tools.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, description: t.description, url: `${baseUrl}/tools/${t.slug}` })) };

  // A card shows the tool's one line (toolLine, src/pages.js): a whole
  // sentence, never a cut.
  const card = (t) => `
      <a class="mk-card ml-card" href="/tools/${esc(t.slug)}">
        <div class="mk-name"><span>${esc(t.slug)}</span><span class="mk-price">${esc(priceWords(t).short)}</span></div>
        <p>${esc(toolLine(t))}</p>
      </a>`;
  const groupsHtml = groups.map((g) => {
    const rows = g.slugs.map((s) => bySlug.get(s)).filter(Boolean);
    return rows.length ? `
<section id="${esc(g.id)}" class="mk-sec">
  <h2>${esc(g.h)}</h2>
  ${g.names
    ? `<ul class="mk-names">${rows.map((t) => `<li><a href="/tools/${esc(t.slug)}">${esc(t.slug)}</a> <span class="mk-price">${esc(priceWords(t).short)}</span></li>`).join("")}</ul>`
    : `<div class="mk-grid ml-grid">${rows.map(card).join("")}</div>`}
</section>` : "";
  }).join("");
  const others = FOCUS_LINKS.filter((l) => l.path !== path).map((l) => `<a href="${l.path}">${l.label}</a>`).join(" and ");

  const firstCall = hero ? codeBlock(quoteCurl(baseUrl, hero, input), { name: "the first call", wrap: true, style: "margin:0" }) : "";
  const docsButton = hero ? `<a class="btn btn-secondary" href="/tools/${esc(hero.slug)}">Docs + sample output</a>` : "";
  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <div class="mk-hero">
      <div>
        <h1 class="ml-h1-display">${esc(h1)}</h1>
        <p class="mk-lede">${esc(lede)}</p>
        ${connect ? `<p class="mk-acts">${connect.button}${docsButton}</p>` : ""}
        ${notes.map((n) => `<p class="mk-text">${n}</p>`).join("\n        ")}
        ${connect ? "" : docsButton}
      </div>
      ${connect ? `<div id="card">
        <h2 class="mk-h">${esc(CARD_CONNECT_HEADING)}</h2>
        ${connect.steps}
        ${connect.address}
      </div>` : `<div>
        ${firstCall}
        <p style="font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-2) 0 0;line-height:1.6;">Sent with no payment, it answers HTTP 402 with the price.${foot ? ` ${foot}` : ""}</p>
      </div>`}
    </div>
  </div>
</header>
${groupsHtml}
${hero ? `<section id="pay" class="mk-sec">
  ${connect ? `<h2>From your own code, paid from a wallet</h2>
  <p class="mk-text">Sent with no payment, this call answers HTTP 402 with the price.${foot ? ` ${foot}` : ""}</p>
  ${firstCall}
  ${callNotes.map((n) => `<p class="mk-text" style="margin-top:var(--sp-4);">${n}</p>`).join("\n  ")}` : "<h2>Pay for the same call</h2>"}
  <p class="mk-text">Set <code>AGENT_KEY</code> to the key of a new wallet holding a few dollars of USDC on Base, never your main wallet.</p>
  ${codeBlock(paidCallSnippet(baseUrl, hero, input), { name: "the paid call", style: "margin:0" })}
</section>` : ""}
<section id="fails" class="mk-sec">
  <h2>If a call fails</h2>
  <p class="mk-text" style="margin:0;">${esc(failedCallFootnote())}${failure ? ` ${esc(failure)}` : ""}</p>
</section>
<section style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-8);">
  <p class="mk-text">For an agent or a directory: <a href="${focusDocPath(path)}">these tools as OpenAPI</a>, with each input, output and price. Also here: ${others}, and <a href="/tools">every other tool</a>.</p>${guide ? `
  <p class="mk-text"><a href="${esc(guide[0])}">${esc(guide[1])}</a></p>` : ""}${connect ? `
  ${connect.notice}` : ""}
  <div class="ml-cta-panel" style="background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-7) var(--sp-7);border-radius:var(--radius);">
    <h2 style="font-weight:700;font-size:var(--fs-2xl);line-height:1.05;letter-spacing:-.025em;margin:0 0 var(--sp-4);color:var(--on-panel);">Wire it into an agent.</h2>
    <div style="display:flex;gap:var(--sp-3);flex-wrap:wrap;">
      <a class="btn btn-primary" href="/start">Add to your agent →</a>
      <a class="btn btn-secondary on-panel" href="${esc(more[0])}">${esc(more[1])}</a>
    </div>
  </div>
</section>
${ledgerFooterCompact()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: path, extraCss: CSS, jsonLd: [crumbs.ld, pageLd, listLd], body });
}
