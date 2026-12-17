// Public analytics dashboard — HTML render of the /api/analytics JSON.
//
// Mirrors the leaderboard.js render pattern: Machine Ledger design system,
// stat cards, table, inline SVG sparkline (no external chart lib), schema
// callout. Reads from the timeseries + totals + topTools returned by
// getAnalytics() in analytics-db.js.
//
// When analytics is disabled (no ANALYTICS_DATABASE_URL / DATABASE_URL) the
// page renders a clean empty state explaining how to enable it on a self-hosted
// instance — same fail-soft behavior as /api/analytics.
import { maxOf } from "./spread-safe.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock } from "./ledger-chrome.js";

import { REPO_URL } from "./repo-link.js";
const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");
const fmtPct = (num, denom) => {
  const d = Number(denom || 0);
  if (!d) return "-";
  return ((Number(num || 0) / d) * 100).toFixed(1) + "%";
};
const fmtMs = (n) => {
  const v = Number(n || 0);
  if (v === 0) return "-";
  if (v < 1000) return v + " ms";
  return (v / 1000).toFixed(2) + " s";
};
const fmtTs = (ts) => {
  if (!ts) return "-";
  const s = typeof ts === "string" ? ts : new Date(ts).toISOString();
  return s.replace("T", " ").slice(0, 16) + "Z";
};

// Inline SVG sparkline. No external dep — just polyline + a baseline so an
// all-zero series still renders something visible. Width/height are fixed so
// the SVG sits comfortably inside the card without forcing a layout shift.
function sparkline(series, { width = 720, height = 80 } = {}) {
  const pts = (series || []).map((r) => Number(r.calls || 0));
  if (!pts.length) return "";
  const max = Math.max(1, maxOf(pts));
  const stepX = pts.length > 1 ? width / (pts.length - 1) : 0;
  const path = pts
    .map((v, i) => `${(i * stepX).toFixed(1)},${(height - (v / max) * (height - 4) - 2).toFixed(1)}`)
    .join(" ");
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" style="width:100%;height:${height}px;display:block">
    <polyline fill="none" stroke="var(--accent)" stroke-width="1.5" points="${path}" />
    <polyline fill="rgba(214,60,26,0.08)" stroke="none" points="0,${height} ${path} ${width},${height}" />
  </svg>`;
}

const AN_EXTRA_CSS = `
.an-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.an-sub{color:var(--muted);margin:0 0 var(--sp-5);font-size:var(--fs-base);max-width:var(--measure);line-height:1.55}
.an-sub b{color:var(--ink);font-weight:600}
.an-grid{display:grid;gap:var(--sp-3);grid-template-columns:repeat(auto-fit,minmax(180px,1fr));margin:0 0 var(--sp-5)}
.an-stat{background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-4h);border-radius:var(--radius);}
.an-stat .an-k{color:var(--on-panel-dim);font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.06em}
.an-stat .an-v{font-family:var(--font-mono);font-size:var(--fs-2xl);color:var(--on-panel);margin-top:var(--sp-1);word-break:break-word}
.an-stat .an-s{color:var(--on-panel-dim);font-family:var(--font-mono);font-size:var(--fs-xs);margin-top:var(--sp-0h)}
.an-panel{background:var(--panel);border:1px solid var(--hairline);overflow:hidden;margin-bottom:var(--sp-4h);border-radius:var(--radius);}
.an-ph{padding:var(--sp-3h) var(--sp-4h);border-bottom:1px solid var(--panel-rule)}
.an-ph h2{margin:0;font-size:var(--fs-lg);color:var(--accent);font-family:var(--font-body);font-weight:700}
.an-ph .an-pn{color:var(--on-panel-dim);font-family:var(--font-mono);font-size:var(--fs-xs);margin-top:var(--sp-0h)}
table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
th{text-align:left;color:var(--on-panel-dim);font-weight:500;font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.04em;padding:var(--sp-2) var(--sp-4h);border-bottom:1px solid var(--panel-rule)}
th.num{text-align:right}
td{padding:var(--sp-2) var(--sp-4h);border-bottom:1px solid var(--panel-rule);color:var(--on-panel);font-family:var(--font-mono);font-size:var(--fs-sm)}
td.num{text-align:right}
td.an-muted{color:var(--on-panel-dim)}
td.an-warn{color:var(--on-panel-warn)}
td.an-danger{color:var(--on-panel-bad)}
.an-stat.an-warn{border-color:var(--on-panel-warn)}
.an-stat.an-warn .an-v{color:var(--on-panel-warn)}
.an-stat.an-danger{border-color:var(--on-panel-bad)}
.an-stat.an-danger .an-v{color:var(--on-panel-bad)}
td a{color:var(--on-panel);text-decoration:none;border-bottom:1px solid transparent}
td a:hover{border-color:var(--accent)}
code{font-family:var(--font-mono);font-size:var(--fs-xs);background:var(--panel);color:var(--on-panel);padding:var(--sp-0h) var(--sp-2);border:1.5px solid var(--panel-rule)}
.an-foot{color:var(--faint);font-size:var(--fs-sm)}
.an-foot a{color:var(--accent);text-decoration:none}
.an-foot a:hover{text-decoration:underline}
.an-winbar{display:flex;gap:var(--sp-2);margin:0 0 var(--sp-4h);flex-wrap:wrap}
.an-winbar a{padding:var(--sp-1) var(--sp-3);border:1px solid var(--hairline);font-family:var(--font-mono);color:var(--faint);text-decoration:none;font-size:var(--fs-sm)}
.an-winbar a.active{color:var(--accent);border-color:var(--accent)}
.an-winbar a:hover{color:var(--ink)}
`;

export function analyticsPage(data, { baseUrl, toolHrefFor = null } = {}) {
  // A telemetry slug is not proof a route exists: pseudo-slugs (_find, _route)
  // and tools whose route is not /api/<slug> (route-execute lives at
  // /api/route/execute) rendered dead links for a month. The resolver maps a
  // slug to a real href or null; null renders plain text, never a guessed URL.
  const slugCell = (safeSlug) => {
    const href = typeof toolHrefFor === "function" ? toolHrefFor(safeSlug) : null;
    return href ? `<a href="${href}" rel="nofollow">${safeSlug}</a>` : `<span>${safeSlug}</span>`;
  };
  // Disabled (no DB): clean, friendly empty state with self-host hint.
  if (!data || !data.enabled) {
    return renderShell({
      baseUrl,
      windowHuman: "-",
      hours: 24,
      body: `
<div class="an-panel">
  <div class="an-ph"><h2>Analytics not enabled on this instance</h2><div class="an-pn">No analytics DB configured.</div></div>
  <div style="padding:var(--sp-4) var(--sp-4h);">
    <p class="an-foot" style="margin:0 0 var(--sp-2);">The hosted instance turns this on by attaching a Postgres plugin and setting <code>ANALYTICS_DATABASE_URL</code> (or sharing the existing <code>DATABASE_URL</code>).</p>
    <p class="an-foot" style="margin:0;">Once enabled, this page surfaces totals, latency percentiles, cache hit rate, and the top tools over a configurable window. JSON: <code>${esc(baseUrl)}/api/analytics?hours=24&amp;top=25</code></p>
  </div>
</div>`,
    });
  }

  if (!data.ok) {
    return renderShell({
      baseUrl,
      windowHuman: "-",
      hours: data.windowHours || 24,
      body: `
<div class="an-panel">
  <div class="an-ph"><h2>Analytics temporarily unavailable</h2><div class="an-pn">Query failed - the DB connection may be warming. Refresh in a few seconds.</div></div>
</div>`,
    });
  }

  const hours = data.windowHours || 24;
  const windowHuman = hours >= 24 && hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
  const includeSynthetic = !!data.includeSynthetic;
  const syntheticHidden = Number(data.syntheticHidden || 0);
  const includeProbes = !!data.includeProbes;
  const probesHidden = Number(data.probesHidden || 0);
  const totals = data.totals || {};
  const top = Array.isArray(data.topTools) ? data.topTools : [];
  const errs = Array.isArray(data.errorTools) ? data.errorTools : [];
  const series = Array.isArray(data.timeseries) ? data.timeseries : [];

  const cacheHitRate = fmtPct(totals.cached, totals.calls);
  const clientErrRate = fmtPct(totals.client_errored, totals.calls);
  const serverErrRate = fmtPct(totals.server_errored, totals.calls);
  const peakHour = series.reduce((best, r) => (Number(r.calls || 0) > Number(best?.calls || 0) ? r : best), null);

  const rows = top
    .map((r, i) => {
      const safeSlug = esc(r.slug);
      // Prefer an explicit rate when present. The public view ships rates rather
      // than counts (counts scale with traffic, which is the volume signal that
      // stays operator-only), so deriving from r.calls alone would blank these
      // cells for every unauthenticated reader.
      const pct = (rateField, countField) =>
        (r[rateField] === null || r[rateField] === undefined)
          ? (r.calls ? fmtPct(r[countField], r.calls) : "-")
          : `${(Number(r[rateField]) * 100).toFixed(1)}%`;
      const cachedPct = pct("cacheRate", "cached");
      const clientErrCellPct = pct("clientErrorRate", "client_errored");
      const serverErrCellPct = pct("serverErrorRate", "server_errored");
      const clientErrClass = (Number(r.client_errored || 0) > 0 || Number(r.clientErrorRate || 0) > 0) ? "an-warn" : "an-muted";
      const serverErrClass = (Number(r.server_errored || 0) > 0 || Number(r.serverErrorRate || 0) > 0) ? "an-danger" : "an-muted";
      return `<tr>
        <td class="num an-muted">${esc(i + 1)}</td>
        <td>${slugCell(safeSlug)}</td>
        <td class="num">${esc(fmtInt(r.calls))}</td>
        <td class="num an-muted">${esc(cachedPct)}</td>
        <td class="num ${clientErrClass}">${esc(clientErrCellPct)}</td>
        <td class="num ${serverErrClass}">${esc(serverErrCellPct)}</td>
        <td class="num">${esc(fmtMs(r.p50_ms))}</td>
        <td class="num">${esc(fmtMs(r.p95_ms))}</td>
      </tr>`;
    })
    .join("");

  const emptyRow = `<tr><td colspan="8" class="an-muted" style="text-align:center;padding:var(--sp-5)">No tool calls in the last ${esc(windowHuman)}. The dashboard starts filling as agents call tools.</td></tr>`;

  const errRows = errs
    .map((r, i) => {
      const safeSlug = esc(r.slug);
      const total = Number(r.errored || 0);
      const c4 = Number(r.client_errored || 0);
      const c5 = Number(r.server_errored || 0);
      const errPct = r.calls ? fmtPct(total, r.calls) : "-";
      return `<tr>
        <td class="num an-muted">${esc(i + 1)}</td>
        <td>${slugCell(safeSlug)}</td>
        <td class="num">${esc(fmtInt(r.calls))}</td>
        <td class="num an-warn">${esc(fmtInt(c4))}</td>
        <td class="num an-danger">${esc(fmtInt(c5))}</td>
        <td class="num">${esc(fmtInt(total))}</td>
        <td class="num">${esc(errPct)}</td>
      </tr>`;
    })
    .join("");
  const errEmpty = `<tr><td colspan="7" class="an-muted" style="text-align:center;padding:var(--sp-5)">No errors in the last ${esc(windowHuman)} - every tool call returned 2xx.</td></tr>`;

  const clientErrClass = (Number(totals.client_errored || 0) > 0) ? "an-warn" : "";
  const serverErrClass = (Number(totals.server_errored || 0) > 0) ? "an-danger" : "";

  const body = `
<div class="an-grid">
  <div class="an-stat"><div class="an-k">Tool calls (${esc(windowHuman)})</div><div class="an-v">${esc(fmtInt(totals.calls))}</div><div class="an-s">across the whole catalog</div></div>
  <div class="an-stat"><div class="an-k">Cache hit rate</div><div class="an-v">${esc(cacheHitRate)}</div><div class="an-s">served from Redis without re-fetching upstream</div></div>
  <div class="an-stat ${clientErrClass}" title="HTTP 4xx - input the tool's schema didn't accept (missing required field, unrecognized shape). Often a UX gap on our side: the caller's intent is clear but we haven't taught the handler to accept their field names. Each one returns the schema + an example so the next call self-corrects.">
    <div class="an-k">Schema mismatches (4xx)</div><div class="an-v">${esc(clientErrRate)}</div><div class="an-s">input we didn't accept - caller gets back the schema + an example</div>
  </div>
  <div class="an-stat ${serverErrClass}" title="HTTP 5xx - the handler threw or its upstream failed. This is the rate that needs fixing.">
    <div class="an-k">Server errors (5xx)</div><div class="an-v">${esc(serverErrRate)}</div><div class="an-s">handler or upstream failure - actionable</div>
  </div>
  <div class="an-stat"><div class="an-k">Latency p50 / p95</div><div class="an-v" style="font-size:var(--fs-lg)">${esc(fmtMs(totals.p50_latency_ms))} / ${esc(fmtMs(totals.p95_latency_ms))}</div><div class="an-s">avg ${esc(fmtMs(totals.avg_latency_ms))}</div></div>
  <div class="an-stat"><div class="an-k">Peak hour</div><div class="an-v" style="font-size:var(--fs-lg)">${esc(fmtTs(peakHour?.ts))}</div><div class="an-s">${esc(fmtInt(peakHour?.calls || 0))} calls</div></div>
</div>

<div class="an-panel">
  <div class="an-ph"><h2>Tool calls per hour (last ${esc(windowHuman)})</h2><div class="an-pn">Live, write-through from the dispatcher - every tool call is recorded after responding (no PII, no caller wallet, no IP).</div></div>
  <div style="padding:var(--sp-3h) var(--sp-4h);">
    ${sparkline(series)}
  </div>
</div>

<div class="an-panel">
  <div class="an-ph"><h2>Top tools by volume (last ${esc(windowHuman)})</h2><div class="an-pn">Click a slug to see the tool's docs page.</div></div>
  <table>
    <thead><tr><th class="num">#</th><th>Tool</th><th class="num">Calls</th><th class="num" title="Share of this tool's calls served from the Redis response cache">Cache %</th><th class="num" title="HTTP 4xx - input the schema didn't accept. Often a UX gap on our side; the tool returns its schema + an example so the next call self-corrects.">4xx %</th><th class="num" title="HTTP 5xx - handler or upstream failure. Actionable.">5xx %</th><th class="num">p50</th><th class="num">p95</th></tr></thead>
    <tbody>${rows || emptyRow}</tbody>
  </table>
</div>

<div class="an-panel">
  <div class="an-ph"><h2>Top error slugs (last ${esc(windowHuman)})</h2><div class="an-pn">Tools ranked by total errored calls. 4xx = caller sent the wrong shape (often a schema-coverage gap we can fix with input aliases). 5xx = handler or upstream broke (the actionable one).</div></div>
  <table>
    <thead><tr><th class="num">#</th><th>Tool</th><th class="num">Calls</th><th class="num" title="HTTP 4xx - schema mismatches">4xx</th><th class="num" title="HTTP 5xx - handler/upstream failures">5xx</th><th class="num">Errors</th><th class="num">Error %</th></tr></thead>
    <tbody>${errRows || errEmpty}</tbody>
  </table>
</div>

<div class="an-panel">
  <div class="an-ph"><h2>What's recorded</h2><div class="an-pn">Privacy-by-default: aggregate counters only.</div></div>
  <div style="padding:var(--sp-3h) var(--sp-4h);">
    <p class="an-foot" style="margin:0 0 var(--sp-2);">Each tool call records five fields after responding: <code>slug</code>, <code>latency_ms</code>, <code>cached</code> (Redis hit), <code>errored</code>, and the HTTP <code>status</code> (so 4xx caller errors and 5xx handler/upstream failures can be told apart). No caller identity, wallet, payment, input, output, or IP is logged. The dashboard reflects exactly what's in the table.</p>
    ${codeBlock(`curl -s ${baseUrl}/api/analytics?hours=24&top=25`, { style: "margin:0" })}
  </div>
</div>`;

  return renderShell({ baseUrl, windowHuman, hours, includeSynthetic, syntheticHidden, includeProbes, probesHidden, body });
}

function renderShell({ baseUrl, windowHuman, hours, includeSynthetic, syntheticHidden, includeProbes, probesHidden, body }) {
  const winbarQs = [includeSynthetic ? "include_synthetic=1" : "", includeProbes ? "include_probes=1" : ""].filter(Boolean).join("&");

  const shellBody = `
<div class="an-wrap">

<section>
<h1 class="ml-h1-display an-h1">Analytics</h1>
<p class="an-sub">Live, public usage data for Agent402. Every tool call records four aggregate fields after responding - slug, latency, cache flag, error flag - with no PII. Window: <b>${esc(windowHuman)}</b>.</p>

<div class="an-winbar">
  ${[1, 24, 24 * 7, 24 * 30].map((h) => {
    return `<a class="${h === hours ? "active" : ""}" href="/analytics?hours=${h}${winbarQs ? "&" + winbarQs : ""}">${h === 1 ? "1h" : h === 24 ? "24h" : h === 168 ? "7d" : "30d"}</a>`;
  }).join("")}
</div>
${(syntheticHidden > 0 || includeSynthetic) ? `<p class="an-foot" style="margin:var(--sp-1) 0 0;font-size:var(--fs-sm);">${includeSynthetic
    ? `Showing <b>all</b> calls (incl. synthetic test traffic). <a href="/analytics?hours=${hours}${includeProbes ? "&include_probes=1" : ""}">Hide synthetic</a>`
    : `<b>${esc(String(syntheticHidden))}</b> synthetic call${syntheticHidden === 1 ? "" : "s"} hidden (CI canary / heartbeat probe). <a href="/analytics?hours=${hours}&include_synthetic=1${includeProbes ? "&include_probes=1" : ""}">Show all</a>`}</p>` : ""}
${(probesHidden > 0 || includeProbes) ? `<p class="an-foot" style="margin:var(--sp-1) 0 0;font-size:var(--fs-sm);">${includeProbes
    ? `Showing <b>probe</b> calls (empty-input scans). <a href="/analytics?hours=${hours}${includeSynthetic ? "&include_synthetic=1" : ""}">Hide probes</a>`
    : `<b>${esc(String(probesHidden))}</b> probe call${probesHidden === 1 ? "" : "s"} hidden (empty-input scans - not real errors). <a href="/analytics?hours=${hours}${includeSynthetic ? "&include_synthetic=1" : ""}&include_probes=1">Show all</a>`}</p>` : ""}
</section>

<section>
${body}
</section>

<section>
<p class="an-foot" style="margin-top:var(--sp-5);">Analytics is open-source - part of <a href="${REPO_URL}">Agent402</a>. Self-hosters get the same dashboard by attaching a Postgres instance.</p>
</section>

</div>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title: "Analytics - Agent402",
    description: "Live, public usage analytics for Agent402 - total tool calls, cache hit rate, latency percentiles, and top tools over a configurable window.",
    canonical: `${baseUrl}/analytics`,
    baseUrl,
    activePath: "__none__",
    extraCss: AN_EXTRA_CSS,
    body: shellBody,
  });
}
