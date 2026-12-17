// Free tools as pages a person can use: /free-tools and one page per tool.
//
// Each page runs a proof-of-work tool from the catalog with no wallet and no
// signup. The page's script (assets/js/free-tool.js) asks /api/pow/challenge
// for the tool's slug, solves it in the browser with Web Crypto and calls the
// tool's own route, the same flow the playground and every agent use. Two
// pages run entirely in the browser, because what a person pastes there can be
// a credential: the JWT decoder (the jwt-decode tool's answer, built in the
// page, so a token is never sent) and the x402 payment tester (it reads a
// 402 the browser itself fetched, or one the visitor pastes).
//
// The pages carry no prices and no style attributes: every rule is a class in
// FREE_TOOL_CSS, so a strict style-src-attr policy holds on them. A page is
// listed only while its tool is on the proof-of-work tier (freeToolPagesFor),
// so a tool that leaves the free tier takes its page out of the sitemap and
// the index, and its path answers 404.
import { ledgerShell, ledgerFooterCompact, esc, jsonScriptTag, jsSrc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { CHAIN_PAGES } from "./market-page.js";
import { isComputePayable } from "./pow.js";
import { previewCardHtml, TOOL_PREVIEW_CSS } from "./tool-previews.js";

export const FREE_TOOLS_PATH = "/free-tools";
export const X402_TESTER_PATH = `${FREE_TOOLS_PATH}/x402-payment-tester`;

// One entry per page. `slug` is the catalog tool the page runs; `run` is
// "route" (proof of work, then the tool's route) or "browser" (built in the
// page). `fields` are the form, in order; `query` names the fields a link may
// prefill (?pm25=35.4), and a field that can hold a credential is never one.
export const FREE_TOOL_PAGES = Object.freeze([
  {
    path: `${FREE_TOOLS_PATH}/aqi-calculator`,
    slug: "aqi-calc",
    run: "route",
    render: "aqi",
    h1: "AQI calculator",
    title: "AQI calculator: US EPA Air Quality Index from concentrations",
    intro: "Enter one or more pollutant concentrations to get the US EPA Air Quality Index, each pollutant's sub-index and the pollutant that sets the overall value. The breakpoints are the EPA's published tables, with the 2024 PM2.5 revision.",
    card: "The US EPA Air Quality Index from pollutant concentrations.",
    query: ["pm25", "pm10", "o3", "co", "so2", "no2"],
    fields: [
      { key: "pm25", label: "PM2.5 (µg/m³, 24-hour)", type: "number", value: "35.4", step: "any" },
      { key: "pm10", label: "PM10 (µg/m³, 24-hour)", type: "number", value: "80", step: "any" },
      { key: "o3", label: "Ozone (ppb, 8-hour)", type: "number", value: "60", step: "any" },
      { key: "co", label: "Carbon monoxide (ppm, 8-hour)", type: "number", value: "", step: "any" },
      { key: "so2", label: "Sulfur dioxide (ppb, 1-hour)", type: "number", value: "", step: "any" },
      { key: "no2", label: "Nitrogen dioxide (ppb, 1-hour)", type: "number", value: "", step: "any" },
    ],
  },
  {
    path: `${FREE_TOOLS_PATH}/loan-amortization-calculator`,
    slug: "amortization",
    run: "route",
    render: "amortization",
    h1: "Loan amortization schedule calculator",
    title: "Loan amortization calculator: payment and full schedule",
    intro: "Enter a loan's principal, annual rate and term to get the payment, the total interest and the schedule. Each row shows how the payment splits between interest and principal, and the balance after it.",
    card: "A loan's payment, total interest and full schedule.",
    query: ["principal", "annualRate", "termYears", "paymentsPerYear"],
    fields: [
      { key: "principal", label: "Principal", type: "number", value: "200000", step: "any", min: "0" },
      { key: "annualRate", label: "Annual rate (%)", type: "number", value: "6", step: "any", min: "0", scale: 0.01 },
      { key: "termYears", label: "Term (years)", type: "number", value: "30", step: "any", min: "0" },
      { key: "paymentsPerYear", label: "Payments per year", type: "select", value: "12", options: [["12", "12 (monthly)"], ["26", "26 (every two weeks)"], ["52", "52 (weekly)"], ["4", "4 (quarterly)"], ["1", "1 (yearly)"]] },
    ],
    fixed: { maxRows: 1200 },
  },
  {
    path: `${FREE_TOOLS_PATH}/json-formatter`,
    slug: "json-format",
    run: "route",
    render: "json",
    h1: "JSON formatter and validator",
    title: "JSON formatter and validator: pretty-print, minify, sort keys",
    intro: "Paste JSON to check that it parses and to pretty-print it, minify it or sort its keys. An error names the position where parsing stopped.",
    card: "Check, pretty-print, minify or sort the keys of JSON.",
    query: [],
    fields: [
      { key: "json", label: "JSON", type: "textarea", value: "{\"name\":\"agent\",\"tools\":[\"json-format\",\"jwt-decode\"],\"active\":true}", rows: 10 },
      { key: "indent", label: "Indentation", type: "select", value: "2", options: [["2", "2 spaces"], ["4", "4 spaces"], ["0", "Minify"]], numeric: true },
      { key: "sortKeys", label: "Sort keys", type: "checkbox", value: false },
    ],
  },
  {
    path: `${FREE_TOOLS_PATH}/jwt-decoder`,
    slug: "jwt-decode",
    run: "browser",
    render: "jwt",
    h1: "JWT decoder",
    title: "JWT decoder: read a token's header and claims",
    intro: "Paste a JSON Web Token to read its header, its claims and whether it has expired. The token is decoded in this page and is not sent anywhere. Decoding does not check the signature.",
    card: "A JSON Web Token's header, claims and expiry, decoded in the page.",
    query: [],
    fields: [
      { key: "token", label: "Token", type: "textarea", value: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZ2VudDQwMiIsIm5hbWUiOiJkZW1vIGFnZW50IiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjk5OTk5OTk5OTl9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c", rows: 5 },
    ],
  },
]);

/** The pages whose tool is in `catalog` and on the proof-of-work tier
 *  (isComputePayable: the predicate the server's POW_SLUGS is built from). */
export function freeToolPagesFor(catalog) {
  const free = new Set(Object.values(catalog || {}).filter((d) => d && d.slug && isComputePayable(d)).map((d) => d.slug));
  return FREE_TOOL_PAGES.filter((p) => free.has(p.slug));
}

/** Every path this module serves, for the sitemap. */
export function freeToolPaths(catalog) {
  return [FREE_TOOLS_PATH, ...freeToolPagesFor(catalog).map((p) => p.path), X402_TESTER_PATH];
}

export const FREE_TOOL_CSS = `
.ft-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-8);}
.ft-h1{font-family:var(--font-body);font-weight:800;letter-spacing:-.02em;font-size:var(--fs-3xl);line-height:1.02;margin:var(--sp-4) 0 var(--sp-3h);color:var(--ink);text-wrap:balance;}
.ft-intro{font-size:var(--fs-lg);line-height:1.55;color:var(--muted);margin:0;max-width:var(--measure);}
.ft-grid{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:var(--sp-6);margin:var(--sp-6) 0 0;align-items:start;}
.ft-form{background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-5);display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--sp-3h) var(--sp-4);}
.ft-field{display:flex;flex-direction:column;gap:var(--sp-1);min-width:0;}
.ft-field.ft-wide,.ft-actions{grid-column:1 / -1;}
.ft-field label{font-size:var(--fs-sm);font-weight:500;color:var(--ink);}
.ft-field input[type="number"],.ft-field input[type="text"],.ft-field input[type="url"],.ft-field select,.ft-field textarea{width:100%;min-width:0;font-family:var(--font-body);font-size:var(--fs-md);padding:var(--sp-2) var(--sp-3);border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);}
.ft-field textarea{font-family:var(--font-mono);font-size:var(--fs-sm);line-height:1.55;resize:vertical;}
.ft-check{flex-direction:row;align-items:center;gap:var(--sp-2);}
.ft-check input{width:18px;height:18px;accent-color:var(--accent);}
@media (pointer: coarse){.ft-check label{display:inline-flex;align-items:center;min-height:var(--tap-min);}}
.ft-actions{display:flex;flex-wrap:wrap;gap:var(--sp-2);align-items:center;}
.ft-status{font-size:var(--fs-sm);color:var(--muted);margin:0;min-height:1.4em;}
.ft-status.ft-bad{color:var(--bad);}
.ft-out{min-width:0;}
.ft-paste{margin-top:var(--sp-4);}
.ft-empty{font-size:var(--fs-base);line-height:1.55;color:var(--muted);border:1px dashed var(--dash);border-radius:var(--radius);padding:var(--sp-5);margin:0;}
.ft-big{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--sp-2) var(--sp-4h);margin:0 0 var(--sp-4h);}
.ft-big-n{font-family:var(--font-mono);font-size:var(--fs-5xl);line-height:1;color:var(--ink);font-variant-numeric:tabular-nums;}
.ft-big-l{font-size:var(--fs-lg);font-weight:600;color:var(--ink);}
.ft-big-s{font-size:var(--fs-base);color:var(--muted);flex-basis:100%;}
.ft-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--sp-3);margin:0 0 var(--sp-4h);padding:0;}
.ft-facts div{background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-3h) var(--sp-4);min-width:0;}
.ft-facts div:last-child:nth-child(odd){grid-column:1 / -1;}
.ft-facts dt{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin:0 0 var(--sp-1);}
.ft-facts dd{margin:0;font-family:var(--font-mono);font-size:var(--fs-lg);color:var(--ink);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}
.ft-tw{overflow-x:auto;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);margin:0 0 var(--sp-4h);max-height:520px;overflow-y:auto;}
.ft-table{border-collapse:collapse;width:100%;font-size:var(--fs-md);}
.ft-table th{position:sticky;top:0;background:var(--card);font-family:var(--font-mono);font-size:var(--fs-2xs);font-weight:500;letter-spacing:.12em;text-transform:uppercase;color:var(--faint);text-align:left;padding:var(--sp-2) var(--sp-3h);border-bottom:1px solid var(--hairline);white-space:nowrap;}
.ft-table td{padding:var(--sp-2) var(--sp-3h);border-bottom:1px solid var(--hairline);color:var(--ink);font-variant-numeric:tabular-nums;}
.ft-table tbody tr:nth-child(even) td{background:var(--card-zebra);}
.ft-table td.ft-num,.ft-table th.ft-num{text-align:right;font-family:var(--font-mono);white-space:nowrap;}
.ft-note{font-size:var(--fs-sm);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-4h);max-width:var(--measure);}
.ft-h2{font-size:var(--fs-xl);font-weight:700;letter-spacing:-.01em;color:var(--ink);margin:0 0 var(--sp-2);}
.ft-raw summary{cursor:pointer;font-size:var(--fs-sm);color:var(--muted);margin:0 0 var(--sp-2);}
.ft-api{margin:var(--sp-7) 0 0;padding:var(--sp-5) 0 0;border-top:1px solid var(--hairline);max-width:var(--measure);}
.ft-api p{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-3);}
.ft-api code{font-family:var(--font-mono);font-size:var(--fs-code-inline);}
.ft-links{display:flex;flex-wrap:wrap;gap:var(--sp-2);}
.ft-cards{margin:var(--sp-6) 0 0;}
.ft-bad-text{color:var(--bad);}
.ft-ok-text{color:var(--ok);}
@media (max-width:900px){.ft-grid{grid-template-columns:minmax(0,1fr);}}
@media (max-width:640px){.ft-h1{font-size:var(--fs-2xl);}.ft-links{flex-direction:column;align-items:stretch;}.ft-wrap{padding:var(--sp-6) var(--sp-4) var(--sp-7);}.ft-form{grid-template-columns:minmax(0,1fr);padding:var(--sp-4);}.ft-facts{grid-template-columns:minmax(0,1fr);}.ft-big-n{font-size:var(--fs-4xl);}}
`;

function fieldHtml(f) {
  const id = `ft-${f.key}`;
  const wide = f.type === "textarea" ? " ft-wide" : "";
  if (f.type === "checkbox") {
    return `<div class="ft-field ft-check${wide}"><input type="checkbox" id="${id}" name="${esc(f.key)}" data-key="${esc(f.key)}" data-type="boolean"${f.value ? " checked" : ""}><label for="${id}">${esc(f.label)}</label></div>`;
  }
  const label = `<label for="${id}">${esc(f.label)}</label>`;
  if (f.type === "textarea") {
    return `<div class="ft-field${wide}">${label}<textarea id="${id}" name="${esc(f.key)}" data-key="${esc(f.key)}" data-type="string" rows="${Number(f.rows) || 6}" spellcheck="false" autocomplete="off">${esc(f.value)}</textarea></div>`;
  }
  if (f.type === "select") {
    const opts = f.options.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(f.value) ? " selected" : ""}>${esc(l)}</option>`).join("");
    return `<div class="ft-field${wide}">${label}<select id="${id}" name="${esc(f.key)}" data-key="${esc(f.key)}" data-type="${f.numeric || f.key === "paymentsPerYear" ? "number" : "string"}">${opts}</select></div>`;
  }
  const extra = `${f.step ? ` step="${esc(f.step)}"` : ""}${f.min ? ` min="${esc(f.min)}"` : ""}${f.scale ? ` data-scale="${esc(String(f.scale))}"` : ""}`;
  return `<div class="ft-field${wide}">${label}<input type="${f.type === "number" ? "number" : "text"}" inputmode="${f.type === "number" ? "decimal" : "text"}" id="${id}" name="${esc(f.key)}" data-key="${esc(f.key)}" data-type="${f.type === "number" ? "number" : "string"}" value="${esc(f.value)}"${extra}></div>`;
}

function apiBlock(baseUrl, def, page) {
  const [method, path] = String(def.route || "").split(" ");
  const runs = page.run === "browser"
    ? "This page builds the same answer as the tool's route, without sending what you paste."
    : "This page calls the tool's route with a proof of work your browser solves, the free path any agent can use.";
  return `<div class="ft-api">
  <h2 class="ft-h2">Use it from code</h2>
  <p>${esc(runs)} The route is <code>${esc(method)} ${esc(path)}</code>; its page lists the inputs, the answer and how an agent calls it.</p>
  <div class="ft-links"><a class="btn btn-secondary btn-sm" href="/tools/${esc(def.slug)}">${esc(def.name || def.slug)} tool</a><a class="btn btn-secondary btn-sm" href="/api/pow">Proof of work</a><a class="btn btn-secondary btn-sm" href="${FREE_TOOLS_PATH}">All free tools</a></div>
</div>`;
}

/** One free tool's page, or null when its tool is not live and free. */
export function freeToolPage(baseUrl, catalog, path) {
  const page = freeToolPagesFor(catalog).find((p) => p.path === path);
  if (!page) return null;
  const def = Object.values(catalog).find((d) => d && d.slug === page.slug);
  const [method, route] = String(def.route || "").split(" ");
  const canonical = `${baseUrl}${page.path}`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Free tools", FREE_TOOLS_PATH], [page.h1, page.path]]);
  const config = { slug: page.slug, run: page.run, render: page.render, method, path: route, query: page.query, fixed: page.fixed || {} };
  const body = `
<div class="ft-wrap">
  ${crumbs.nav}
  <h1 class="ft-h1">${esc(page.h1)}</h1>
  <p class="ft-intro">${esc(page.intro)}</p>
  <div class="ft-grid" data-layout-pair>
    <form class="ft-form" id="ftForm" novalidate>
      ${page.fields.map(fieldHtml).join("\n      ")}
      <div class="ft-actions"><button type="submit" class="btn btn-primary" id="ftRun">${page.run === "browser" ? "Decode" : "Calculate"}</button><p class="ft-status" id="ftStatus" role="status" aria-live="polite"></p></div>
    </form>
    <section class="ft-out" id="ftOut" aria-live="polite" aria-label="Result">
      <p class="ft-empty">The result appears here.</p>
    </section>
  </div>
  ${apiBlock(baseUrl, def, page)}
</div>
${ledgerFooterCompact()}
${jsonScriptTag("ft-config", config)}
<script src="${jsSrc("free-tool.js")}"></script>`;
  const jsonLd = [crumbs.ld, {
    "@context": "https://schema.org", "@type": "WebApplication", "@id": canonical, name: page.h1, url: canonical,
    description: page.intro, applicationCategory: "UtilitiesApplication", operatingSystem: "Any", isAccessibleForFree: true,
    publisher: siteOrgRef(baseUrl),
  }];
  return ledgerShell({ title: page.title, description: page.intro, canonical, baseUrl, activePath: "/playground", extraCss: FREE_TOOL_CSS, jsonLd, body });
}

/** The CAIP-2 ids (and the short names an x402 v1 offer uses) the tester
 *  names, read from the chain pages so a new chain needs no edit here. */
export function testerChainNames() {
  const out = {};
  for (const c of Object.values(CHAIN_PAGES)) {
    if (c.caip2) out[c.caip2] = c.chainName;
    if (c.networkParam) out[c.networkParam] = c.chainName;
  }
  return out;
}

/** The x402 payment tester: a URL the browser fetches itself, or a pasted 402. */
export function x402TesterPage(baseUrl) {
  const canonical = `${baseUrl}${X402_TESTER_PATH}`;
  const h1 = "x402 payment tester";
  const intro = "Enter the address of a paid endpoint to read its HTTP 402 answer: the payment options it accepts, the amount, the networks and where the payment goes. The request is made by your browser and nothing is paid. When a server does not let a browser read its answer, paste the answer instead.";
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Free tools", FREE_TOOLS_PATH], [h1, X402_TESTER_PATH]]);
  const config = { run: "x402", chains: testerChainNames() };
  const body = `
<div class="ft-wrap">
  ${crumbs.nav}
  <h1 class="ft-h1">${esc(h1)}</h1>
  <p class="ft-intro">${esc(intro)}</p>
  <div class="ft-grid" data-layout-pair>
    <div>
      <form class="ft-form" id="ftForm" novalidate>
        <div class="ft-field ft-wide"><label for="ft-url">Endpoint address</label><input type="url" id="ft-url" data-key="url" data-type="string" placeholder="https://api.example.com/paid" autocomplete="off" spellcheck="false"></div>
        <div class="ft-field"><label for="ft-method">Method</label><select id="ft-method" data-key="method" data-type="string"><option value="GET">GET</option><option value="POST">POST</option></select></div>
        <div class="ft-actions"><button type="submit" class="btn btn-primary" id="ftRun">Read the 402</button><p class="ft-status" id="ftStatus" role="status" aria-live="polite"></p></div>
      </form>
      <form class="ft-form ft-paste" id="ftPaste" novalidate>
        <div class="ft-field ft-wide"><label for="ft-raw">Or paste a 402 answer</label><textarea id="ft-raw" rows="6" spellcheck="false" autocomplete="off" placeholder="PAYMENT-REQUIRED: eyJ4NDAy..."></textarea></div>
        <div class="ft-actions"><button type="submit" class="btn btn-secondary">Decode</button></div>
      </form>
    </div>
    <section class="ft-out" id="ftOut" aria-live="polite" aria-label="Result">
      <p class="ft-empty">The decoded offer appears here. It reads the <code>PAYMENT-REQUIRED</code> header (x402 v2), a JSON body with <code>accepts</code> (x402 v1) and an MPP <code>WWW-Authenticate: Payment</code> challenge.</p>
    </section>
  </div>
  <div class="ft-api">
    <h2 class="ft-h2">Use it from code</h2>
    <p>The x402-quote tool reads any endpoint's 402 from our server and answers the same fields as JSON, for an agent. When a payment is refused, the payment check page lists every reason this server gives and what to change.</p>
    <div class="ft-links"><a class="btn btn-secondary btn-sm" href="/tools/x402-quote">x402-quote tool</a><a class="btn btn-secondary btn-sm" href="/x402-test">Payment check</a><a class="btn btn-secondary btn-sm" href="${FREE_TOOLS_PATH}">All free tools</a></div>
  </div>
</div>
${ledgerFooterCompact()}
${jsonScriptTag("ft-config", config)}
<script src="${jsSrc("free-tool.js")}"></script>`;
  const jsonLd = [crumbs.ld, {
    "@context": "https://schema.org", "@type": "WebApplication", "@id": canonical, name: h1, url: canonical,
    description: intro, applicationCategory: "DeveloperApplication", operatingSystem: "Any", isAccessibleForFree: true,
    publisher: siteOrgRef(baseUrl),
  }];
  return ledgerShell({ title: "x402 payment tester: decode any endpoint's 402", description: intro, canonical, baseUrl, activePath: "/x402-test", extraCss: FREE_TOOL_CSS, jsonLd, body });
}

/** The index of the free tool pages. */
export function freeToolsIndexPage(baseUrl, catalog) {
  const canonical = `${baseUrl}${FREE_TOOLS_PATH}`;
  const h1 = "Free tools";
  const intro = "Calculators, formatters and decoders that run in this page with no wallet and no signup. Each one is a tool from the catalog, the same one an agent calls.";
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, [h1, FREE_TOOLS_PATH]]);
  const items = [
    ...freeToolPagesFor(catalog).map((p) => ({ path: p.path, h: p.h1, card: p.card, slug: p.slug, route: true })),
    // The tester reads a 402 in the browser; its card shows the answer the x402-quote tool gives for the same read.
    { path: X402_TESTER_PATH, h: "x402 payment tester", card: "Read an endpoint's HTTP 402: what it accepts, the amount and the networks (paste it when the browser cannot read it).", slug: "x402-quote", route: false },
  ];
  const defOf = (slug) => Object.values(catalog || {}).find((d) => d && d.slug === slug);
  // Each card shows its tool's answer to the published example (src/tool-previews.js); a page with no preview keeps a plain card.
  const cardHtml = (i) => previewCardHtml(defOf(i.slug), { href: i.path, title: i.h, text: i.card, headingTag: "h2", route: i.route })
    || `<article class="tpv-card"><div class="tpv-meta"><h2 class="tpv-h"><a class="ml-tap" href="${esc(i.path)}">${esc(i.h)}</a></h2><p class="tpv-text">${esc(i.card)}</p></div></article>`;
  const body = `
<div class="ft-wrap">
  ${crumbs.nav}
  <h1 class="ft-h1">${esc(h1)}</h1>
  <p class="ft-intro">${esc(intro)}</p>
  <div class="tpv-grid tpv-grid-2 ft-cards">
    ${items.map(cardHtml).join("\n    ")}
  </div>
  <div class="ft-api">
    <h2 class="ft-h2">More free tools</h2>
    <p>The playground runs any tool on the proof-of-work tier from one form, and every tool page shows how an agent calls it.</p>
    <div class="ft-links"><a class="btn btn-secondary btn-sm" href="/playground">Playground</a><a class="btn btn-secondary btn-sm" href="/tools">All tools</a></div>
  </div>
</div>
${ledgerFooterCompact()}`;
  const jsonLd = [crumbs.ld, {
    "@context": "https://schema.org", "@type": "CollectionPage", "@id": canonical, name: h1, url: canonical, description: intro,
    hasPart: items.map((i) => ({ "@type": "WebApplication", name: i.h, url: `${baseUrl}${i.path}` })),
    publisher: siteOrgRef(baseUrl),
  }];
  return ledgerShell({ title: "Free tools: calculators, formatters and decoders", description: intro, canonical, baseUrl, activePath: "/playground", extraCss: FREE_TOOL_CSS + TOOL_PREVIEW_CSS, jsonLd, body });
}
