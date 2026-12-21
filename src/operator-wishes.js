// Token-gated /__operator/wishes dashboard — the full agent demand board,
// including single-source and below-threshold clusters the public never sees
// ranked. Same auth model and visual language as operator.js:
// AGENT402_OPERATOR_TOKEN via Authorization / X-Operator-Token header or the
// /__operator/login session cookie (never a ?token= URL — audit A402-07).
//
// Why operator-only: the raw feed at /api/wishes is deliberately public (a
// aggregate demand signal), and the paid demand-radar tool sells the analysis
// layer on top. This page is the OPERATOR's full view of the same data — every cluster, ranked, with the qualification verdict spelled
// out — so it lives behind the token, not on a public route.
//
// aggregate is the getWishesAggregate() output. Its `text` field is raw
// buyer-supplied text and is escaped here, where it is rendered. Every other
// value is numeric/ISO.
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";

const fmt = (iso) => String(iso || "").replace("T", " ").slice(0, 16) + "Z";

const NOT_DEMAND = {
  placeholder: "placeholder text",
  one_word_search: "one word, only searched for: may be a product or seller name; one explicit request lifts this",
};

// A cluster's story at a glance: qualified (would auto-open an issue), or the
// reason it won't. Mirrors clusterQualifies in wish.js.
function verdict(c, threshold) {
  // The resolver's closest catalog match, shown as evidence and never as a
  // verdict. It scores name similarity, not whether a tool answers a need, so
  // it may not outrank "qualified": a lexical coincidence must never bury real
  // demand, which is exactly what the old "served" label did.
  const near = c.closestMatch ? ` - closest catalog match ${c.closestMatch.slug} (${c.closestMatch.score})` : "";
  if (c.notDemand) return { label: "not a request", color: "var(--faint)", note: `${NOT_DEMAND[c.notDemand] || c.notDemand}${near}` };
  if (c.qualified) return { label: "qualified", color: "var(--ok)", note: `opens an issue${near}` };
  if (c.count < threshold) return { label: "below", color: "var(--faint)", note: `needs ${threshold - c.count} more${near}` };
  const distinct = ["api", "mcp", "find-miss"].filter((s) => (c.sources?.[s] || 0) > 0).length;
  if (distinct < 2) return { label: "single-source", color: "var(--warn)", note: `one surface, not corroborated${near}` };
  return { label: "held", color: "var(--warn)", note: `not yet sustained${near}` };
}

// An intent judgment, shown as its own thing. Measured on sixteen live rows
// (2026-09-21): adverts read 0.83-0.96, plain wishes 0.96-0.98 on the other
// side, nothing in between. The probability is printed because a reader
// deciding whether to trust a row deserves the number, not just the word.
function intentCell(c) {
  const i = c.intent;
  if (!i) return `<span class="ow-faint ow-small">-</span>`;
  const color = i.kind === "advertisement" ? "var(--bad)" : i.kind === "unclear" ? "var(--warn)" : "var(--faint)";
  const word = i.kind === "advertisement" ? "advert" : i.kind === "unclear" ? "unclear" : "wish";
  return `<span class="ow-badge" style="color:${color};border-color:color-mix(in srgb,${color} 33%,transparent)">${esc(word)}</span>`
    + `<div class="ow-note">p=${esc(Number(i.p).toFixed(2))}</div>`;
}

// The re-rank verdict, which answers the question the board could not: is this
// row something to BUILD, or something find failed to rank? Kept out of
// verdict() for the same reason intent is: it must not reach what opens an issue.
function rerankCell(c) {
  const r = c.rerank;
  if (!r) return `<span class="ow-faint ow-small">-</span>`;
  const style = {
    "catalog-gap": ["var(--ok)", "build"],
    "index-miss": ["var(--bad)", "alias"],
    confirmed: ["var(--faint)", "found"],
    consider: ["var(--warn)", "maybe"],
    unclear: ["var(--faint)", "unclear"],
  }[r.kind] || ["var(--faint)", r.kind];
  const slug = r.slug && r.kind !== "confirmed" ? ` ${esc(r.slug)}` : "";
  return `<span class="ow-badge" style="color:${style[0]};border-color:color-mix(in srgb,${style[0]} 33%,transparent)">${esc(style[1])}</span>`
    + `<div class="ow-note">${esc(Number(r.confidence).toFixed(2))}${slug}</div>`;
}

export function operatorWishesPage(baseUrl, aggregate) {
  const { distinctClusters = 0, totalWishes = 0, threshold = 5, qualifyMinSpanHours = 24, clusters = [] } = aggregate || {};
  const atThreshold = clusters.filter((c) => c.count >= threshold);
  const qualified = atThreshold.filter((c) => c.qualified);
  const held = atThreshold.filter((c) => !c.qualified && !c.notDemand);
  const apart = clusters.filter((c) => c.notDemand);

  const summary = `<div class="ow-grid">
    <div class="ow-stat"><div class="ow-k">Distinct clusters</div><div class="ow-v">${esc(distinctClusters)}</div></div>
    <div class="ow-stat"><div class="ow-k">Total wishes</div><div class="ow-v">${esc(totalWishes)}</div></div>
    <div class="ow-stat"><div class="ow-k">At threshold (${esc(threshold)})</div><div class="ow-v">${esc(atThreshold.length)}</div></div>
    <div class="ow-stat"><div class="ow-k">Qualified</div><div class="ow-v" style="color:var(--ok)">${esc(qualified.length)}</div></div>
    <div class="ow-stat"><div class="ow-k">Held (spam/near-miss)</div><div class="ow-v" style="color:var(--warn)">${esc(held.length)}</div></div>
    <div class="ow-stat"><div class="ow-k">Not a request</div><div class="ow-v">${esc(apart.length)}</div></div>
  </div>`;

  const rowsOf = (list) => list.map((c) => {
    const v = verdict(c, threshold);
    const s = c.sources || {};
    const src = `${s.api || 0}/${s.mcp || 0}/${s["find-miss"] || 0}`;
    return `<tr>
      <td class="ow-mono ow-num">${esc(c.count)}</td>
      <td><span class="ow-badge" style="color:${v.color};border-color:color-mix(in srgb,${v.color} 33%,transparent)">${esc(v.label)}</span><div class="ow-note">${esc(v.note)}</div></td>
      <td>${intentCell(c)}</td>
      <td>${rerankCell(c)}</td>
      <td class="ow-mono ow-faint" title="api / mcp / find-miss">${esc(src)}</td>
      <td class="ow-mono ow-small ow-faint">${esc(fmt(c.firstSeen))}<br>${esc(fmt(c.lastSeen))}</td>
      <td class="ow-text">${esc(c.text)}</td>
    </tr>`;
  }).join("");

  const tableOf = (list) => `<div class="ow-tbl-wrap"><table>
        <thead><tr>
          <th class="ow-num">Count</th><th>Verdict</th><th title="Advert judgment - opt in with ?intent=1; spends per uncached row">Intent</th><th title="Build-vs-alias - opt in with ?rerank=1; spends per uncached query">Re-rank</th><th title="api / mcp / find-miss">a/m/f</th><th>First / last</th><th>Normalized request</th>
        </tr></thead>
        <tbody>${rowsOf(list)}</tbody>
      </table></div>`;
  const asked = clusters.filter((c) => !c.notDemand);
  const table = clusters.length
    ? `${asked.length ? tableOf(asked) : ""}${apart.length ? `<h2 class="ow-h2">Not read as requests</h2>
  <p class="ow-sub">Placeholder text, and single words callers only searched for (most are product or seller names). Counted and kept, never qualified.</p>
  ${tableOf(apart)}` : ""}`
    : `<p class="ow-empty">No wishes recorded yet. Demand lands here from POST /api/wish, MCP request_tool, and /api/find misses.</p>`;

  const extraCss = `
.ow-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.ow-sub{color:var(--muted);margin:0 0 var(--sp-5);font-size:var(--fs-md);line-height:1.55}
.ow-sub a{color:var(--accent);text-decoration:none}
.ow-sub a:hover{text-decoration:underline}
.ow-sub code{font-family:var(--font-mono);font-size:var(--fs-xs);background:var(--panel);color:var(--on-panel);padding:var(--sp-0h) var(--sp-2);border:1px solid var(--hairline);border-radius:var(--radius);}
.ow-h2{font-size:var(--fs-lg);margin:var(--sp-6) 0 var(--sp-2)}
.ow-grid{display:grid;gap:var(--sp-2);grid-template-columns:repeat(auto-fit,minmax(130px,1fr));margin:0 0 var(--sp-5)}
.ow-stat{background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-3) var(--sp-4);border-radius:var(--radius);}
.ow-stat .ow-k{color:var(--on-panel-dim);font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.06em}
.ow-stat .ow-v{font-family:var(--font-mono);font-size:var(--fs-lg);color:var(--on-panel);margin-top:var(--sp-0h)}
.ow-tbl-wrap{background:var(--panel);border:1px solid var(--hairline);overflow:hidden;border-radius:var(--radius);}
table{width:100%;border-collapse:collapse}
th{text-align:left;color:var(--on-panel-dim);font-weight:500;font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.04em;padding:var(--sp-2) var(--sp-3h);border-bottom:1px solid var(--panel-rule);background:var(--ink-panel)}
td{padding:var(--sp-2) var(--sp-3h);border-bottom:1px solid var(--panel-rule);vertical-align:top;font-size:var(--fs-sm);color:var(--on-panel)}
tr:last-child td{border-bottom:0}
.ow-mono{font-family:var(--font-mono)}
.ow-num{text-align:right;width:64px}
.ow-small{font-size:var(--fs-xs)}
.ow-faint{color:var(--on-panel-dim)}
.ow-badge{display:inline-block;border:1px solid var(--panel-rule);padding:var(--sp-0h) var(--sp-2);font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.04em}
.ow-note{color:var(--on-panel-dim);font-size:var(--fs-2xs);margin-top:var(--sp-0h)}
.ow-text{max-width:520px;word-break:break-word}
.ow-empty{background:var(--card);border:1px solid var(--hairline);padding:var(--sp-6);text-align:center;color:var(--faint);border-radius:var(--radius);}
`;

  // Auth is the /__operator session cookie (set at POST /__operator/login),
  // sent automatically with same-origin requests — so nav is plain links, no
  // token in the URL or sessionStorage (audit A402-07).
  const body = `
<div class="ow-wrap">
  <h1 class="ml-h1-display ow-h1">Agent demand</h1>
  <p class="ow-sub">The full wish board, ranked - every cluster including single-source and below-threshold, which the public feed never shows ranked. A cluster auto-opens a GitHub issue only when <b>qualified</b> (count &ge; ${esc(threshold)} and either &ge;2 sources or sustained past ${esc(qualifyMinSpanHours)}h, and neither placeholder text nor a single word that was only searched for). Not public - gated by <code>AGENT402_OPERATOR_TOKEN</code>. <b>Intent</b> is blank unless you add <code>?intent=1</code>: it asks a paid model whether a row is a seller advertising rather than a request, and spends per uncached row. It annotates only - it can never change a count or a verdict. <b>Re-rank</b> (<code>?rerank=1</code>) asks the same model which catalog tool actually does the job: <b>build</b> means nothing we sell does it, so the row is real demand; <b>alias</b> means we DO sell it and /api/find ranked it below something else, so the fix is a curated alias rather than a new tool. Both propose only. <a href="/__operator">Back to operator</a> &middot; <form method="POST" action="/__operator/logout" style="display:inline;margin:0"><button type="submit" style="background:none;border:0;padding:0;color:var(--accent);font:inherit;cursor:pointer">Log out</button></form></p>
  ${summary}
  ${table}
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title: "Operator · Agent demand - Agent402",
    description: "Agent402 operator dashboard - full agent demand board.",
    canonical: `${baseUrl}/__operator/wishes`,
    baseUrl,
    activePath: "__none__",
    extraCss,
    body,
  });
}
