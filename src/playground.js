// Playground — interactive tool-tester page.  Lets visitors pick any Agent402
// tool, fill in its inputs, solve a proof-of-work challenge in the browser, and
// see the live JSON response.  Server-rendered HTML plus one same-origin
// vanilla script, assets/js/playground.js (no frameworks, no third-party
// scripts).
//
// NOTE: highlightJson() in assets/js/playground.js uses .innerHTML to render
// syntax-highlighted JSON output. The input is pre-serialized JSON passed
// through that file's escH() HTML-escaper before the highlight regex runs, so
// user-controlled values never reach the DOM un-escaped.

import { ledgerShell, ledgerFooterCompact, esc, jsonScriptTag, fmtNum, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { toolList } from "./pages.js";
import { isComputePayable } from "./pow.js";
import { creditsSalesEnabled } from "./credits-sales.js";


/** One tool's full entry, as the page builds its form from it: the route,
 *  the price and the input schema with its example. Served inline for the
 *  tool the page opens on and at PLAYGROUND_TOOL_PATH/<slug> for the rest. */
export function playgroundToolEntry(catalog, slug) {
  const hit = Object.entries(catalog || {}).find(([, d]) => d && d.slug === slug);
  if (!hit) return null;
  const [routeKey, def] = hit;
  const [method, path] = String(def.route || routeKey).split(" ");
  return {
    method,
    path,
    name: def.name || def.slug,
    slug: def.slug,
    category: def.category || "other",
    description: def.description || "",
    price: def.price,
    computePayable: isComputePayable(def),
    discovery: def.discovery
      ? { input: def.discovery.input, inputSchema: def.discovery.inputSchema }
      : undefined,
  };
}

export const PLAYGROUND_TOOL_PATH = "/api/playground/tools";
const DEFAULT_SLUG = "hash";

/** The picker's index: the free-tier tools only (the ones this page can
 *  run), with what the search box reads. No schemas: a tool's form comes
 *  from its full entry, inline for the opening tool, fetched for the rest. */
export function playgroundIndex(catalog) {
  return Object.values(catalog || {})
    .filter((d) => d && d.slug && isComputePayable(d))
    .map((d) => ({ slug: d.slug, name: d.name || d.slug, category: d.category || "other", description: d.description || "" }));
}

/** `variant`: the request carried a query (a preselected tool, ?slug=...).
 *  Such a URL is the same page as /playground, so it is kept out of the
 *  index (robots.txt also disallows it) while its links are still followed.
 *  `slug`: the tool the page opens on (any catalog tool, paid ones show
 *  their price); unknown or absent, the default free tool. */
export function playgroundPage(baseUrl, catalog, { variant = false, slug = null } = {}) {
  const freeCount = fmtNum(toolList(catalog).filter(isComputePayable).length);
  const title = "Playground - try Agent402 tools for free";
  const description = `Try any of Agent402's ${freeCount} free-tier tools directly in your browser. No signup, no wallet - proof-of-work pays automatically.`;
  const canonical = `${baseUrl}/playground`;

  // The page ships the picker's index and the one tool it opens on. Every
  // other tool's form is fetched when it is picked (PLAYGROUND_TOOL_PATH),
  // so the page no longer carries every schema in the catalog.
  const index = playgroundIndex(catalog);
  const asked = slug ? playgroundToolEntry(catalog, String(slug)) : null;
  // A ?slug= no tool carries opens the default tool, and the page says so
  // (escaped) instead of silently swapping the tool the link asked for.
  const unknownSlug = slug && !asked ? String(slug) : null;
  const opening = asked
    || playgroundToolEntry(catalog, DEFAULT_SLUG)
    || (index[0] ? playgroundToolEntry(catalog, index[0].slug) : null);
  const toolsPayload = { index, tool: opening, toolPath: PLAYGROUND_TOOL_PATH };
  const extraCss = `
  .crumb{max-width:1180px;margin:0 auto;padding:18px 30px 0}
  .crumb .ml-crumb-nav{margin:0}
  .pg-title{max-width:1180px;margin:0 auto;padding:10px 30px 0}
  .pg-title h1{font-family:var(--font-display);font-weight:400;letter-spacing:-.01em;font-size:var(--fs-5xl);line-height:.96;margin:0 0 8px}
  .pg-title p{color:var(--muted);font-size:var(--fs-base);margin-top:4px}
  .pg-wrap{max-width:1180px;margin:24px auto 0;padding:0 30px;display:flex;gap:20px}
  .pg-left{flex:0 0 60%;min-width:0}
  .pg-right{flex:1;min-width:0}
  @media(max-width:760px){.pg-wrap{flex-direction:column}.pg-left,.pg-right{flex:none;width:100%}}
  .pg-label{display:block;font-size:var(--fs-sm);font-weight:500;color:var(--ink);margin:0 0 6px}
  .pg-note{margin:0 0 14px;padding:12px 14px;border:1px solid var(--hairline);border-left:3px solid var(--warn);border-radius:var(--radius);background:var(--card);font-size:var(--fs-base);line-height:1.55;color:var(--ink)}
  .pg-note a{color:var(--accent)}
  .pg-search{width:100%;padding:10px 14px;border:1px solid var(--control);background:var(--card);color:var(--ink);font-size:var(--fs-base);outline:none;font-family:var(--font-body)}
  .pg-search:focus{border-color:var(--accent)}
  .pg-search::placeholder{color:var(--faint)}
  .pg-select{width:100%;margin-top:10px;padding:10px 14px;border:1px solid var(--control);background:var(--card);color:var(--ink);font-size:var(--fs-base);outline:none;font-family:var(--font-body);cursor:pointer}
  .pg-select:focus{border-color:var(--accent)}
  .pg-select optgroup{color:var(--faint);font-style:normal}
  .pg-select option{color:var(--ink);background:var(--card)}
  .pg-info{margin-top:16px;padding:14px 16px;border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);}
  .pg-info .tool-name{font-size:var(--fs-lg);font-weight:700}
  .pg-info .tool-desc{color:var(--muted);font-size:var(--fs-md);margin-top:4px}
  .pg-info .tool-meta{margin-top:8px;font-size:var(--fs-sm);color:var(--faint);font-family:var(--font-mono)}
  .pg-info .tool-meta span{margin-right:14px}
  .pg-fields{margin-top:14px}
  .pg-field{margin-bottom:10px}
  .pg-field label{display:block;font-size:var(--fs-md);color:var(--faint);margin-bottom:3px;font-family:var(--font-mono)}
  .pg-field input[type="text"],.pg-field input[type="number"]{width:100%;padding:8px 12px;border:1px solid var(--control);background:var(--paper);color:var(--ink);font-size:var(--fs-md);font-family:var(--font-mono);outline:none}
  .pg-field input:focus{border-color:var(--accent)}
  .pg-field .chk-wrap{display:flex;align-items:center;gap:8px}
  .pg-field input[type="checkbox"]{accent-color:var(--accent);width:16px;height:16px}
  .pg-btn{margin-top:14px;padding:10px 22px;border:none;font-size:var(--fs-base);font-family:var(--font-mono);font-weight:700;cursor:pointer;transition:opacity var(--dur-fast)}
  .pg-btn.run{background:var(--panel);color:var(--on-panel)}
  .pg-btn.run:hover{opacity:.85}
  .pg-btn.run:disabled{opacity:.5;cursor:not-allowed}
  .pg-paid{margin:16px 0 0;font-size:var(--fs-base);line-height:1.55;color:var(--muted)}
  .pg-paid a{color:var(--accent);white-space:nowrap}
  .pg-status{margin-top:10px;font-size:var(--fs-md);color:var(--faint);font-family:var(--font-mono)}
  .pg-status.err{color:var(--bad)}
  .pg-status .spin{display:inline-block;width:14px;height:14px;border:2px solid var(--faint);border-top-color:var(--accent);border-radius:50%;animation:spin var(--dur-spin) linear infinite;vertical-align:middle;margin-right:6px}
  @keyframes spin{to{transform:rotate(360deg)}}
  .pg-result{padding:16px;border:1px solid var(--hairline);background:var(--card);min-height:300px;position:sticky;top:80px;border-radius:var(--radius);}
  .pg-result .placeholder{color:var(--faint);font-size:var(--fs-md);text-align:center;padding-top:100px}
  .pg-result pre{white-space:pre-wrap;word-break:break-word;font-family:var(--font-mono);font-size:var(--fs-sm);line-height:1.55;max-height:70vh;overflow:auto}
  .pg-result .timing{font-size:var(--fs-sm);color:var(--faint);margin-bottom:10px;font-family:var(--font-mono)}
  .pg-result .err{color:var(--bad)}
  .json-str{color:var(--accent)}
  .json-num{color:var(--t-cyan)}
  .json-key{color:var(--ink)}
  .json-bool{color:var(--t-violet)}
  .json-null{color:var(--faint)}
  `;

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Playground", "/playground"]]);
  const pageBody = `
<section>
<div class="crumb">${crumbs.nav}</div>
<div class="pg-title">
  <h1>Playground</h1>
  <p>Try any of Agent402's ${freeCount} free-tier tools directly in your browser. No signup, no wallet - proof-of-work pays automatically.</p>
</div>
</section>
<section>
<div class="pg-wrap" data-base="${esc(baseUrl)}"${creditsSalesEnabled() ? ' data-credits="1"' : ""}>
  <div class="pg-left">
${unknownSlug ? `    <p class="pg-note" role="status">No tool is named <code>${esc(unknownSlug)}</code>. The playground opened on ${esc(opening ? opening.name : "its default tool")}; pick another below or <a href="/tools">browse every tool</a>.</p>
` : ""}    <label class="pg-label" for="pgSearch">Search the free tools</label>
    <input class="pg-search" id="pgSearch" type="text" placeholder="e.g. hash" autocomplete="off">
    <select class="pg-select" id="pgSelect" aria-label="Tool to try"><option value="">Loading tools...</option></select>
    <div id="pgForm"></div>
  </div>
  <div class="pg-right">
    <div class="pg-result" id="pgResult">
      <div class="placeholder">Pick a tool and hit Run</div>
    </div>
  </div>
</div>
</section>
${ledgerFooterCompact()}
${jsonScriptTag("pg-tools-data", toolsPayload)}
<script src="/js/playground.js"></script>`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    activePath: "/playground",
    extraCss,
    jsonLd: crumbs.ld,
    body: pageBody,
    ...(variant ? { robots: "noindex, follow" } : {}),
  });
}
