// Interactive API docs — Swagger-style browsable reference generated from the
// live OpenAPI spec. Lets developers browse endpoints, see schemas, and try
// tools via the playground's PoW solver.

import { ledgerShell, ledgerFooterCompact, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { markdownAlternate } from "./markdown-negotiation.js";

export function apiExplorerPage(baseUrl) {
  const canonical = `${baseUrl}/docs/api/explorer`;
  const title = "API Explorer - interactive Agent402 reference";
  const description = "Browse every endpoint and inspect its schema, then try the free proof-of-work tools in the playground. Generated from the OpenAPI spec.";

  const extraCss = `
.ae-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0}
.ae-search{width:100%;max-width:560px;padding:var(--sp-3) var(--sp-4);background:var(--card);border:1px solid var(--control);color:var(--ink);font-family:var(--font-mono);font-size:var(--fs-md);outline:none;margin-bottom:var(--sp-3h)}
.ae-search:focus{border-color:var(--accent)}
.ae-count{margin-left:var(--sp-3);color:var(--faint);font-family:var(--font-mono);font-size:var(--fs-xs);white-space:nowrap}
/* The category chips: whole buttons in a balanced line box, so a wrapped row never leaves one chip alone. */
.ae-cats{display:block;text-wrap:balance;margin-bottom:var(--sp-5)}.ae-cats>.ae-cat-btn{margin:0 var(--sp-2) var(--sp-2) 0}
/* On a phone the category chips are one sideways strip, so no row ends on a stray chip. */
@media (max-width:600px){.ae-cats{display:flex;flex-wrap:nowrap;overflow-x:auto;padding-bottom:var(--sp-1)}.ae-cat-btn{flex:none}}
.ae-endpoint{background:var(--card);border:1px solid var(--hairline);margin-bottom:var(--sp-2);overflow:hidden;border-radius:var(--radius);}
.ae-ep-head{display:flex;align-items:center;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4h);cursor:pointer;user-select:none}
.ae-ep-head:hover{background:var(--card-zebra)}
.ae-method{font-family:var(--font-mono);font-size:var(--fs-xs);font-weight:700;padding:var(--sp-0h) var(--sp-2);min-width:48px;text-align:center}
.ae-method.GET{color:var(--ok)}
.ae-method.POST{color:var(--accent)}
.ae-path{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink)}
.ae-ep-name{color:var(--faint);font-size:var(--fs-sm);margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:300px}
.ae-ep-body{display:none;border-top:1px solid var(--hairline);padding:var(--sp-4) var(--sp-4h)}
.ae-endpoint.open .ae-ep-body{display:block}
.ae-section{margin-bottom:var(--sp-3)}
.ae-section-title{font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);text-transform:uppercase;letter-spacing:.1em;margin-bottom:var(--sp-1)}
.ae-schema{background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-3) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-xs);line-height:1.6;overflow-x:auto;color:var(--on-panel);border-radius:var(--radius);}
.ae-prop{margin:var(--sp-1) 0}
.ae-prop-name{color:var(--accent)}
.ae-prop-type{color:var(--on-panel-dim)}
.ae-prop-desc{color:var(--on-panel-muted);font-style:italic;margin-left:var(--sp-2)}
@media(max-width:640px){.ae-ep-name{display:none}}
`;

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Docs", "/docs"], ["API Explorer", "/docs/api/explorer"]]);
  const body = `
<div class="ae-wrap">
${crumbs.nav}
<div data-md="skip" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3h);">$ GET /docs/api/explorer</div>
<h1 class="ml-h1-display">API Explorer.</h1>
<p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-6);">Browse every endpoint and inspect its input schema; the free proof-of-work tools open straight in the playground. Data from <a href="/openapi.json" style="color:var(--accent);text-decoration:underline;text-underline-offset:3px;">/openapi.json</a>.</p>
<input data-md="skip" class="ae-search" id="aeSearch" type="text" placeholder="Search endpoints..." autocomplete="off" aria-label="Search endpoints..."><span data-md="skip" class="ae-count" id="aeCount"></span>
<div data-md="skip" class="ae-cats" id="aeCats"></div>
<div data-md="skip" id="aeList" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);">Loading...</div>
</div>

<section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
</section>

${ledgerFooterCompact()}
<script src="/js/api-explorer.js"></script>`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/docs", extraCss, jsonLd: crumbs.ld, body, alternates: markdownAlternate(baseUrl, "/docs/api/explorer") });
}
