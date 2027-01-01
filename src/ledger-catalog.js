// Machine Ledger — Catalog page (/tools), Aug 2026 revamp.
// Tab strip (Tools / Skill packs / Playground / Pricing / Integrations),
// live search, "browse by category" table whose pays-with column is read from
// the tools (free, paid or both; card first while credits are on sale), free-tier + paid-tools explainer, closing CTA.

import { minOf } from "./spread-safe.js";
import { siteOrgLd, mppOffered } from "./site-org.js";
import { payLine, payLineHtml } from "./positioning.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { ledgerShell, ledgerFooterCompact, esc, fmtNum, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { toolList, CATEGORIES } from "./pages.js";
import { weatherTools, WEATHER_PATH } from "./weather-page.js";
import { isComputePayable, powCostPhrase } from "./pow.js";
import { RAILS_OR } from "./rails.js";
import { isPhoneReady, phoneReadyDefinition } from "./phone-ready.js";
import { creditsPay } from "./credits-coverage.js";
import { creditsConnectorOn, creditsSalesEnabled } from "./credits-sales.js";
import { previewGridHtml, CATALOG_PREVIEW_SLUGS, TOOL_PREVIEW_CSS } from "./tool-previews.js";
import { proseHtml } from "./prose-html.js";
import { callPriceLabel } from "./quoted-from.js";

/**
 * The tool filters a /tools query asks for, read strictly: `pay` is free or
 * paid (anything else is all), `phone` is on only as "1". Nothing else in the
 * query reaches the page.
 */
export function parseToolFilter(query = {}) {
  const pay = query && (query.pay === "free" || query.pay === "paid") ? query.pay : "all";
  const phone = Boolean(query && query.phone === "1");
  return { pay, phone };
}

/** The sets the filters select, from the same predicates the page shows.
 *  `cardCredits`: the connector signs in to card credits (creditsConnectorOn),
 *  so a paid tool the credits gate pays works on a phone too. */
export function toolFilterSets(tools, { cardCredits = creditsConnectorOn() } = {}) {
  const free = tools.filter(isComputePayable);
  return { all: tools, free, paid: tools.filter((t) => !isComputePayable(t)), phone: tools.filter((t) => isPhoneReady(t, { cardCredits })) };
}



export function ledgerCatalogPage(baseUrl, catalog, skillPacks, query = {}, { cardCredits = creditsConnectorOn(), cards = creditsSalesEnabled() } = {}) {
  const paidWith = cards ? "card" : "usdc";
  const tools = toolList(catalog);
  const filter = parseToolFilter(query);
  const count = tools.length;
  const freeCount = tools.filter(isComputePayable).length;
  // The cheapest price the catalog charges, read from the catalog (the stat
  // strip and the paid-tools copy must not carry a typed floor).
  const floorUsd = (() => {
    const nums = tools.map((t) => Number(String(t?.price ?? "").replace(/[^0-9.]/g, ""))).filter((n) => Number.isFinite(n) && n > 0);
    return nums.length ? minOf(nums) : 0;
  })();
  const floorLabel = floorUsd ? String(floorUsd) : "-";
  const packCount = Array.isArray(skillPacks) ? skillPacks.length : 42;

  // ---- category data, with a REAL per-category "pays with" derivation ----
  // Categories are not homogeneous: real data shows several (crypto, data,
  // payments, skill-pack, time, validation, web, api) mix free and paid
  // tools. A hardcoded per-category CPU/USDC guess would misrepresent that -
  // e.g. "time" is 9 free + 1 paid, not purely free. Derived here from
  // isComputePayable() per tool, the same source src/ledger-home.js already
  // uses for the sitewide free-tier count, so it can't drift into a second,
  // competing classification.
  const catEntries = Object.entries(CATEGORIES);
  const catData = catEntries.map(([key, { label, blurb }]) => {
    const inCat = tools.filter((t) => t.category === key);
    if (!inCat.length) return null;
    const cpuCount = inCat.filter(isComputePayable).length;
    // Tools bound to the paying wallet take no credits: a category of only those says wallet.
    const byCard = cards && inCat.some((t) => !isComputePayable(t) && creditsPay(t));
    const paidWith = byCard ? "card" : cards ? "wallet" : "usdc";
    const pays = cpuCount === inCat.length ? "cpu" : cpuCount === 0 ? "usdc" : "mixed";
    const payColor = pays === "cpu" ? "var(--ok)" : pays === "usdc" ? "var(--accent)" : "var(--muted)";
    const payLabel = pays === "mixed" ? `${paidWith} + free` : pays === "cpu" ? "free" : paidWith;
    return { key, label, blurb, count: inCat.length, href: key === "skill-pack" ? "/skills" : `/tools/category/${key}`, pays, payLabel, payColor };
  }).filter(Boolean);


  // ---- filters: free or paid, and works on phone (server-rendered from the
  // query, so they work with no script; catalog-search.js applies them in
  // place). The list shows once a filter is chosen.
  const sets = toolFilterSets(tools, { cardCredits });
  const phoneSlugs = new Set(sets.phone.map((t) => t.slug));
  const matches = (t) => (filter.pay === "all" || (filter.pay === "free") === isComputePayable(t)) && (!filter.phone || phoneSlugs.has(t.slug));
  const active = filter.pay !== "all" || filter.phone;
  const shown = tools.filter(matches).length;
  const countText = (n) => (n ? `${fmtNum(n)} ${n === 1 ? "tool" : "tools"}` : "No tool matches these filters.");
  const rowsHtml = [...tools].sort((a, b) => String(a.name || a.slug).localeCompare(String(b.name || b.slug))).map((t) => {
    const free = isComputePayable(t);
    // A route quoted per request reads "from" and the least a served request
    // pays, the one rule every listing prints (src/quoted-from.js).
    return `<li class="tl-row" data-pay="${free ? "free" : "paid"}" data-phone="${phoneSlugs.has(t.slug) ? "1" : "0"}"${active && matches(t) ? "" : " hidden"}><a href="/tools/${esc(t.slug)}">${esc(t.name || t.slug)}</a><span class="tl-price">${free ? "free" : esc(callPriceLabel(t))}</span></li>`;
  }).join("");
  const chip = (type, name, value, label, n, checked) => `<label class="tl-chip"><input type="${type}" name="${name}" value="${value}"${checked ? " checked" : ""}><span>${esc(label)}</span><span class="tl-n">${fmtNum(n)}</span></label>`;
  const filterHtml = `<section id="filter" style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">Filter the tools.</h2>
  <form class="tl-filter" method="get" action="/tools#filter" data-credits-connector="${cardCredits ? "on" : "off"}">
    <fieldset class="tl-group"><legend class="tl-sr">Price</legend>${chip("radio", "pay", "all", "All", sets.all.length, filter.pay === "all")}${chip("radio", "pay", "free", "Free", sets.free.length, filter.pay === "free")}${chip("radio", "pay", "paid", "Paid", sets.paid.length, filter.pay === "paid")}</fieldset>
    ${chip("checkbox", "phone", "1", "Works on phone", sets.phone.length, filter.phone)}
    <button type="submit" class="btn btn-secondary" data-tl-submit>Show tools</button>
  </form>
  <p class="tl-def">${esc(phoneReadyDefinition({ cardCredits }))}</p>
  <div id="tl-results"${active ? "" : " hidden"}>
    <p id="tl-count" role="status" aria-live="polite">${esc(countText(shown))}</p>
    <ul class="tl-list">${rowsHtml}</ul>
  </div>
</section>`;

  // ---- cards: a few tools with their answers to their own published
  // examples (src/tool-previews.js; made ahead of time, never a call per view).
  const previewGrid = previewGridHtml(catalog, CATALOG_PREVIEW_SLUGS);

  // ---- SEO ----
  const canonical = baseUrl + "/tools";
  const title = "500+ pay-per-call tools for AI agents - Agent402 Tools";
  const description = `500+ tools an AI agent can call. ${payLine({ mpp: mppOffered() })} ${fmtNum(freeCount)} run free on proof-of-work. Browse by category or by task.`;

  const orgLd = siteOrgLd(baseUrl);
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Tools", "/tools"]]);
  const pageLd = { "@type": "CollectionPage", "@id": `${canonical}#page`, name: "Agent402 Tools", url: canonical, description, isPartOf: { "@id": `${baseUrl}/#website` }, mainEntity: { "@id": `${canonical}#categories` } };
  const listLd = { "@type": "ItemList", "@id": `${canonical}#categories`, name: "Tool categories", itemListOrder: "https://schema.org/ItemListUnordered", itemListElement: catData.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: c.label, url: `${baseUrl}${c.href}` })) };
  const appLd = { "@type": "SoftwareApplication", "@id": `${canonical}#app`, name: "Agent402 Tools", applicationCategory: "DeveloperApplication", operatingSystem: "HTTP, MCP (streamable HTTP)", offers: { "@type": "AggregateOffer", offerCount: String(count), lowPrice: "0.001", highPrice: "1.50", priceCurrency: "USD", description: "Per-call micropayments in USDC, or free via single-use sha256 proof-of-work on pure-CPU tools" } };

  const extraCss = `
/* The stat strip: one row of five at full width; under 720px the count spans the row and the other four pair up (1 + 2 + 2), so no figure stands alone. */
.cat-stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));column-gap:var(--sp-4h);margin-top:var(--sp-6);border-top:1px dashed var(--dash)}
.cat-stats>div{padding:var(--sp-4) 0;border-right:1px dashed var(--dash);padding-right:var(--sp-4h)}
.cat-stats>div:last-child{border-right:0;padding-right:0}
@media (max-width:719px){.cat-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.cat-stats>div:first-child{grid-column:1/-1}.cat-stats>div{border-right:0;padding-right:0}.cat-stats>div:nth-child(2n){border-right:1px dashed var(--dash);padding-right:var(--sp-4h)}}
.cat-note{font-size:var(--fs-sm);line-height:1.55;color:var(--muted);margin:var(--sp-3h) 0 0;max-width:var(--measure)}
@media (max-width:359px){.cat-stats>div>div:last-child{white-space:normal!important;letter-spacing:.06em!important}}
.cat-scroll{overflow-x:auto}
.cat-scroll table{min-width:780px}
/* A category name is a row head and keeps one line beside its blurb (the phone card below gives it the full row). */
@media (min-width:601px){.cat-row>th{white-space:nowrap}}
table{border-collapse:collapse;width:100%}
/* A phone reads each category as a card: its name and tool count on one line, the blurb under them, then
   how it is paid. Sideways scrolling hid the blurb, which is the part that says what is in the category. */
@media (max-width:600px){
.cat-scroll table{min-width:0}
.cat-scroll table,.cat-scroll tbody{display:block}
.cat-scroll thead{display:none}
.cat-row{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:var(--sp-3);padding:var(--sp-3h) var(--sp-4)}
.cat-row>th,.cat-row>td{display:block;padding:0!important;text-align:left!important;min-width:0}
.cat-row>th{grid-column:1/-1}
.cat-row>td:nth-child(3){grid-column:2;grid-row:3;text-align:right!important;white-space:nowrap;margin-top:var(--sp-1)}
.cat-row>td:nth-child(3)::after{content:" tools"}
.cat-row>.cat-blurb{grid-column:1/-1;margin-top:var(--sp-1)}
.cat-row>td:nth-child(4){grid-column:1;grid-row:3;margin-top:var(--sp-1)}
}
@media (max-width:900px){.cat-2col{grid-template-columns:minmax(0,1fr)!important}}
.cat-search-wrap{border:1px solid var(--control)}
.tl-filter{display:flex;flex-wrap:wrap;align-items:center;gap:var(--sp-2)}
.tl-group{display:flex;flex-wrap:wrap;gap:var(--sp-2);border:0;margin:0;padding:0;min-width:0}
.tl-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.tl-chip{display:inline-flex;align-items:center;gap:var(--sp-2);min-height:44px;padding:0 var(--sp-3h);border:1px solid var(--control);border-radius:var(--radius);background:var(--card);color:var(--ink);font-size:var(--fs-md);white-space:nowrap;cursor:pointer}
.tl-chip:has(input:checked){border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
.tl-chip input{accent-color:var(--accent);margin:-3px;width:24px;height:24px}
.tl-n{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);font-variant-numeric:tabular-nums}
.tl-def{color:var(--muted);font-size:var(--fs-md);line-height:1.5;margin:var(--sp-3) 0 0;max-width:var(--measure)}
#tl-count{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-5) 0 var(--sp-2)}
.tl-list{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));column-gap:var(--sp-6);border-top:1px solid var(--hairline)}
.tl-row{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-3);min-height:44px;border-bottom:1px solid var(--hairline)}
.tl-row[hidden],.tl-filter [data-tl-submit][hidden]{display:none}
.tl-row a{color:var(--ink);text-decoration:none;font-size:var(--fs-md);min-width:0;padding:var(--sp-2) 0}
.tl-row a:hover{color:var(--accent)}
.tl-price{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);white-space:nowrap}
.tl-row[data-pay="free"] .tl-price{color:var(--ok)}
@media (max-width:900px){.tl-list{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:600px){.tl-list{grid-template-columns:minmax(0,1fr)}.tl-filter>.tl-chip,.tl-group{width:100%}.tl-group .tl-chip{flex:1 1 0;justify-content:center;padding:0 var(--sp-2)}}

.cat-search-wrap:focus-within{border-color:var(--accent)}
${TOOL_PREVIEW_CSS}`;


  // Weather has a page of its own: the first row, not a category (the stats and the category list leave it out).
  const weather = weatherTools(catalog);
  const weatherRow = weather.length ? [{ key: "weather", label: "Weather", blurb: "Rank sites by weather risk in one call; forecasts, history, air quality, alerts, solar and wind output, flood and climate risk.", count: weather.length, href: WEATHER_PATH, payLabel: weather.some(isComputePayable) ? `${paidWith} + free` : paidWith, payColor: "var(--muted)" }] : [];
  const catRowsHtml = [...weatherRow, ...catData].map((c) =>
    `<tr class="cat-row" data-cat="${esc(c.key)}" style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:700;padding:var(--sp-3h) var(--sp-4h);color:var(--ink);font-size:var(--fs-base);"><a href="${esc(c.href)}" class="ml-tap" style="color:var(--ink);text-decoration:none;">${esc(c.label)}</a></th><td class="cat-blurb" style="padding:var(--sp-3h) var(--sp-4h);color:var(--muted);font-size:var(--fs-md);line-height:1.5;">${proseHtml(c.blurb, esc)}</td><td style="padding:var(--sp-3h) var(--sp-4h);text-align:right;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);font-variant-numeric:tabular-nums;">${fmtNum(c.count)}</td><td style="padding:var(--sp-3h) var(--sp-4h);text-align:right;font-family:var(--font-mono);font-size:var(--fs-xs);white-space:nowrap;"><span style="color:${c.payColor};">${esc(c.payLabel)}</span></td></tr>`
  ).join("");

  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-6);">
    ${crumbs.nav}
    <h1 class="ml-h1-display">Our tools</h1>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);margin:0;max-width:var(--measure);">500+ tools for your AI app or your code. ${payLineHtml({ cards, mpp: mppOffered(), attrs: 'style="color:var(--ink);border-bottom:1px solid var(--dash);text-decoration:none;"' })} ${fmtNum(freeCount)} of them are free. These are <em style="color:var(--ink);font-style:normal;font-weight:500;">our own</em> tools; for every tool in the index, ours and other sellers', see <a href="/marketplace/tools" style="color:var(--ink);border-bottom:1px solid var(--accent);text-decoration:none;">all indexed tools</a>.</p>

    <div class="cat-search-wrap" style="display:flex;gap:0;background:var(--card);max-width:100%;margin:var(--sp-5) 0 0;">
      <label for="cat-search" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);">Search tools</label>
      <span style="font-family:var(--font-mono);color:var(--accent);padding:0 var(--sp-3);display:flex;align-items:center;font-weight:700;">⌕</span>
      <input id="cat-search" type="text" placeholder="Search every tool by task" style="flex:1;min-width:0;background:transparent;border:none;outline:none;color:var(--ink);font-family:var(--font-mono);font-size:var(--fs-md);padding:var(--sp-3h) 0;" aria-label="Search every tool by task, with the same free /api/find agents call">
    </div>
    <p id="cat-find-status" role="status" aria-live="polite" style="display:none;max-width:var(--measure);margin:var(--sp-3h) 0 0;font-size:var(--fs-md);line-height:1.5;color:var(--muted);"></p>
    <div id="cat-results" style="display:none;max-width:100%;margin:var(--sp-3h) 0 0;border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);"></div>

    <div class="cat-stats">
      <div><div style="font-family:var(--font-mono);font-weight:700;font-size:var(--fs-xl);line-height:1;font-variant-numeric:tabular-nums;">${fmtNum(count)}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin-top:var(--sp-1);white-space:nowrap;">tools</div></div>
      <div><div style="font-family:var(--font-mono);font-weight:700;font-size:var(--fs-xl);line-height:1;font-variant-numeric:tabular-nums;color:var(--ok);">${fmtNum(freeCount)}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin-top:var(--sp-1);white-space:nowrap;">free tools</div></div>
      <div><div style="font-family:var(--font-mono);font-weight:700;font-size:var(--fs-xl);line-height:1;font-variant-numeric:tabular-nums;"><span style="color:var(--accent);">$</span>${esc(floorLabel)}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin-top:var(--sp-1);white-space:nowrap;">lowest price</div></div>
      <div><div style="font-family:var(--font-mono);font-weight:700;font-size:var(--fs-xl);line-height:1;font-variant-numeric:tabular-nums;">${catData.length}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin-top:var(--sp-1);white-space:nowrap;">categories</div></div>
      <div><div style="font-family:var(--font-mono);font-weight:700;font-size:var(--fs-xl);line-height:1;font-variant-numeric:tabular-nums;">0</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin-top:var(--sp-1);white-space:nowrap;">api keys needed</div></div>
    </div>
  </div>
</header>

${previewGrid ? `<section id="answers" style="max-width:1180px;margin:0 auto;padding:var(--section-gap) var(--gutter) 0;">
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-4h);color:var(--ink);">What the tools answer.</h2>
  ${previewGrid}
</section>

` : ""}${filterHtml}

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);">$ <code>GET /api/pricing</code></div>
  <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0;color:var(--ink);">Browse by category.</h2>
  <div class="ml-meta" style="margin:var(--sp-2) 0 var(--sp-3h);"><span>counts from the live catalog</span></div>
  <div class="cat-scroll" style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
    <table style="font-size:var(--fs-md);">
      <thead>
        <tr style="border-bottom:1px solid var(--hairline);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);">
          <th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);width:250px;">category</th>
          <th scope="col" style="text-align:left;font-weight:700;padding:var(--sp-3) var(--sp-4h);">what is in it</th>
          <th scope="col" style="text-align:right;font-weight:700;padding:var(--sp-3) var(--sp-4h);white-space:nowrap;">tools</th>
          <th scope="col" style="text-align:right;font-weight:700;padding:var(--sp-3) var(--sp-4h);white-space:nowrap;">pays with</th>
        </tr>
      </thead>
      <tbody id="cat-body">${catRowsHtml}</tbody>
    </table>
  </div>
  <p id="cat-empty" style="display:none;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);padding:var(--sp-4h) 0;text-align:center;">No categories match "<span id="cat-empty-q"></span>". Try <a href="/api/find" style="color:var(--accent);"><code>GET /api/find</code></a> for a task-level search across every tool.</p>
  <p class="cat-note">A tool can appear under more than one category, so the column does not sum to ${fmtNum(count)}. ${cards ? '<span style="color:var(--accent);">card</span> means its tools are paid per call, most of them with prepaid credits you buy by card, or from a wallet; <span style="color:var(--accent);">wallet</span> means a wallet only' : '<span style="color:var(--accent);">usdc</span> means its tools are paid per call from a wallet'}; <span style="color:var(--ok);">free</span> means your machine solves a short proof-of-work instead of paying; <span style="color:var(--muted);white-space:nowrap;">${paidWith} + free</span> means the category mixes both.</p>
</section>

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  <div class="cat-2col ml-pair ml-grid ml-grid-2">
    <div style="padding:var(--sp-6);background:var(--footer-bg);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--ok);margin-bottom:var(--sp-3h);">FREE TIER</div>
      <h2 style="font-weight:700;font-size:var(--fs-2xl);margin:0 0 var(--sp-3h);color:var(--ink);">The proof-of-work free tier</h2>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4);">Most pure-CPU tools are payable in compute. Your machine solves a single-use sha256 puzzle (${esc(powCostPhrase())}) and the call goes through. No wallet, no funding.</p>
      ${codeBlock(`<span style="color:var(--on-panel-faint);"># the MCP connector solves it for you
</span>claude mcp add --transport http -s user \
  agent402 https://agent402.tools/mcp`, { name: "the install command", html: true, wrap: true, style: "margin:0 0 var(--sp-4)" })}
      <a href="/playground" class="ml-tap-up" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1.5px solid var(--ok);padding-bottom:var(--sp-0h);">watch it run in the playground →</a>
    </div>
    <div style="padding:var(--sp-6);background:var(--footer-bg);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-3h);">PAID TOOLS</div>
      <h2 style="font-weight:700;font-size:var(--fs-2xl);margin:0 0 var(--sp-3h);color:var(--ink);">Prices</h2>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4);">Anything that costs us money to run (live search, browser rendering, inference, stored memory) is priced per call and states its price${cards ? " on its page and" : ""} in the 402 challenge.${cards ? ' Prepaid <a href="/credits" style="color:var(--ink);border-bottom:1px solid var(--dash);text-decoration:none;">credits bought by card</a> pay for most of them with no wallet.' : ""} A failed x402 call is not charged (a payment that lands late is repaid after on-chain proof), and there is no key to leak. x402 settles in ${esc(RAILS_OR)}. ${SETTLE_FIRST_SENTENCE}</p>
      ${codeBlock(`<span style="color:var(--on-panel-faint);"># price, asset and rail, before paying
</span>curl -i "https://agent402.tools/api/search?q=x402+adoption"`, { name: "the price check", html: true, wrap: true, style: "margin:0 0 var(--sp-4)" })}
      <a href="/pricing" class="ml-tap-up" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1.5px solid var(--accent);padding-bottom:var(--sp-0h);">the full price list →</a>
    </div>
  </div>
</section>

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-8);">
  <div class="ml-cta-panel" style="background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-7) var(--sp-7);position:relative;overflow:hidden;border-radius:var(--radius);">
    <div style="position:relative;">
      <h2 style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-3h);color:var(--on-panel);">Find a tool by task</h2>
      <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--on-panel-muted);margin:0 0 var(--sp-5);max-width:var(--measure);">Paste the MCP URL and describe the job: the hosted connector picks the tool, solves the proof-of-work for the free tools and hands back the result. ${cards && cardCredits ? "Sign in there to pay for the other tools with credits bought by card, or install agent402-mcp with a wallet key and it signs each payment." : "Install agent402-mcp with a wallet key and it signs the payment for every other tool too."}</p>
      <div style="display:flex;gap:var(--sp-3);flex-wrap:wrap;">
        <a class="btn btn-primary on-panel" href="/start">Add to your agent →</a>
        <a class="btn btn-secondary on-panel" href="/playground">Try the playground</a>
        <a class="btn btn-secondary on-panel" href="/skills">Bigger jobs → skill packs</a>
      </div>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--on-panel-muted);margin:var(--sp-4) 0 0;">Guides: <a href="/guides/one-api-for-search-screenshots-pdf-ocr" style="color:var(--on-panel);">search, screenshots, PDF and OCR from one API</a>, <a href="/pay-per-call-api" style="color:var(--on-panel);">${cards ? "pay per call by card" : "pay-per-call APIs"}</a>, <a href="/paid-mcp-tools" style="color:var(--on-panel);">${cards && cardCredits ? "our connector for Claude" : "paid MCP tools"}</a>.</p>
    </div>
  </div>
</section>
${ledgerFooterCompact()}

<script src="/js/catalog-search.js"></script>`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/tools", jsonLd: [orgLd, crumbs.ld, pageLd, listLd, appLd], extraCss, body, alternates: [{ type: "text/markdown", href: `${baseUrl}/tools.md` }] });
}
