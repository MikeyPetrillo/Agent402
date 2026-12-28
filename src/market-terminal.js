// Dense terminal surface for the marketplace chain pages.
//
// The market pages were built as prose: 15-21px body copy, generous vertical
// rhythm, three big metric cards, a roster of soft-edged rows. That reads well
// for a paragraph and badly for a market, where the job is to put many rows of
// comparable numbers in front of someone at once and let them move between
// them without reaching for a mouse.
//
// This module is the dense alternative: a fixed-height multi-panel grid, a
// monospaced tabular scale, a virtualizable roster, real sparklines, a ticker
// strip and a status bar. It renders server-side and complete - every row, the
// selection, the numbers - so the page works with JavaScript off and with the
// behaviour script (assets/js/market-terminal.js) it gains windowing, keyboard
// navigation and incremental search.
//
// TOKENS. Every colour here comes from the --t-* scale defined in
// ledger-chrome.js, in BOTH themes, so this surface follows the site theme
// rather than pinning itself dark. See that block for the palette rationale
// and scripts/test-terminal-tokens.js for the contrast proof. Nothing in this
// file may carry a literal hex: a dense grid is exactly where a hardcoded
// colour survives review and then renders invisible in the other theme, and
// the guard fails the build for one.
//
// NUMBERS. Tabular figures and a fixed decimal scale, because the entire point
// of a column of numbers is that the digits line up. Anything derived rather
// than measured says so in the markup it sits in - a sparkline over a capped
// scan is drawn from a floor, and the panel labels it.
// No import from market-page.js on purpose: that module will import this one,
// and a cycle between two render modules is the kind that resolves fine until
// someone reorders an import and a const reads undefined at module scope. The
// two fields needed from the chain descriptor are passed in instead.
import { maxOf } from "./spread-safe.js";
import { esc, fmtNum as num } from "./ledger-chrome.js";

/** Compact money for a column: $1.2k / $12.3k / $1.23M, two significant
 *  decimals under a thousand so sub-cent rails stay readable. */
export function compactUsd(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}k`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(4)}`;
}
const pct = (n) => `${n > 0 ? "+" : ""}${(Number(n) || 0).toFixed(1)}%`;

/** Direction of the most recent half of a series against the half before it.
 *  Returns null when there is not enough data to say, which the caller must
 *  render as "flat/unknown" rather than as zero - an absent trend is not a
 *  trend of nothing. */
export function trendOf(values = []) {
  const v = values.map((x) => Number(x) || 0);
  if (v.length < 4) return null;
  const mid = Math.floor(v.length / 2);
  const prior = v.slice(0, mid).reduce((a, b) => a + b, 0);
  const recent = v.slice(mid).reduce((a, b) => a + b, 0);
  if (prior === 0 && recent === 0) return null;
  if (prior === 0) return { dir: "up", pct: 100 };
  const change = ((recent - prior) / prior) * 100;
  return { dir: change > 1 ? "up" : change < -1 ? "down" : "flat", pct: change };
}

/** Inline sparkline. No script, no library, no network: an SVG path scaled to
 *  the series' own maximum with a filled area under it. Stroke and fill are
 *  currentColor so a caller sets direction by colouring the wrapper, which
 *  keeps the theme switch free. aria-hidden because the figure beside it is
 *  the accessible value - a screen reader gains nothing from the shape. */
export function sparkline(values = [], { w = 120, h = 28 } = {}) {
  const v = values.map((x) => Number(x) || 0);
  if (v.length < 2) return `<svg class="t-spark" width="${w}" height="${h}" aria-hidden="true"></svg>`;
  const max = Math.max(maxOf(v), 0);
  const step = w / (v.length - 1);
  const y = (n) => (max > 0 ? h - 1 - (n / max) * (h - 2) : h - 1);
  const pts = v.map((n, i) => `${(i * step).toFixed(2)},${y(n).toFixed(2)}`);
  return `<svg class="t-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true" focusable="false">`
    + `<path class="t-spark-a" d="M0,${h} L${pts.join(" L")} L${w},${h} Z"/>`
    + `<path class="t-spark-l" d="M${pts.join(" L")}"/></svg>`;
}

/** The slice of a series that was actually OBSERVED.
 *
 *  A truncated scan walks newest-first and stops, so the days at the far end
 *  of the window were never reached. They arrive here as zeros, which are
 *  indistinguishable from a genuinely quiet day - and a zero that means "not
 *  scanned" is not a measurement. Measured on production 2026-09-20: the
 *  busiest seller on Base scanned 17 of ~30 days inside the budget, the
 *  remaining 21 buckets read zero, and the trend that produced rendered
 *  +4369.9% for traffic that is roughly flat, with a sparkline drawing a
 *  cliff out of the gap.
 *
 *  So on a truncated scan the leading run of all-zero buckets is dropped
 *  rather than drawn, and the caller must not claim a direction over what is
 *  left: the recent days are known, the window is not. */
export function observedSlice(buckets = [], truncated = false) {
  if (!truncated || !buckets.length) return buckets;
  const empty = (b) => !(Number(b?.tx) || 0) && !(Number(b?.usd) || 0) && !(Number(b?.buyers) || 0);
  let i = 0;
  while (i < buckets.length && empty(buckets[i])) i++;
  return i >= buckets.length ? buckets : buckets.slice(i);
}

/** One headline metric: label, value, trend, sparkline.
 *  `known` false means the series is a partial window, so no direction is
 *  claimed however clean the remaining numbers look. */
function metric(label, value, series, { hint = "", known = true } = {}) {
  const t = known ? trendOf(series) : null;
  const dir = t ? t.dir : "flat";
  return `<div class="t-metric t-${dir}">
      <div class="t-metric-h"><span class="t-label">${esc(label)}</span>${t ? `<span class="t-delta">${esc(pct(t.pct))}</span>` : `<span class="t-delta t-na">--</span>`}</div>
      <div class="t-metric-v">${esc(value)}</div>
      ${sparkline(series, { w: 168, h: 30 })}
      ${hint ? `<div class="t-metric-n">${esc(hint)}</div>` : ""}
    </div>`;
}

/** Ticker strip. Real rows only - each entry is a seller the page already
 *  lists with numbers it already has. The marquee is CSS, duplicated once for
 *  a seamless loop, and stops dead under prefers-reduced-motion (see the CSS),
 *  because a permanently moving strip is a genuine accessibility problem and
 *  this one carries no information the panels below do not. */
export function terminalTicker(rows = []) {
  if (!rows.length) return "";
  const cell = (r) => {
    const d = r.dir === "up" ? "t-up" : r.dir === "down" ? "t-down" : "t-flat";
    const arrow = r.dir === "up" ? "▲" : r.dir === "down" ? "▼" : "▬";
    return `<span class="t-tick ${d}"><b>${esc(r.host)}</b><span class="t-tick-v">${esc(r.value)}</span><span class="t-tick-d">${arrow}${r.pct != null ? esc(pct(r.pct)) : ""}</span></span>`;
  };
  const run = rows.map(cell).join("");
  return `<div class="t-ticker" role="region" aria-label="Recent seller activity" tabindex="0">
      <div class="t-ticker-rail">${run}</div>
    </div>`;
}

/** The per-seller marks a row carries beside its host: the MPP wire and the
 *  router's dispatch verdict, each with its reason in the title. A row with
 *  no verdict (the host, or a seller the handler did not label) gets none. */
function rowMarks(r) {
  const out = [];
  if (r.mpp === true) out.push(`<span class="t-mark" title="Also reachable over the native MPP wire">MPP</span>`);
  const d = r.dispatch;
  if (d && typeof d === "object") {
    out.push(d.eligible
      ? `<span class="t-mark is-on" title="the router will buy from this seller (${esc(d.reason || "")})">router buys${d.via ? ` via ${esc(d.via)}` : ""}</span>`
      : `<span class="t-mark" title="the router does not buy from this seller now: ${esc(d.reason || "")}">router skips</span>`);
  }
  return out.length ? " " + out.join(" ") : "";
}
/** The seller's own display name beside its host, when the seller publishes
 *  one that is not just the host again. */
function nameMark(r) {
  const name = String(r.name || "").trim();
  if (!name || name.toLowerCase() === String(r.host || "").toLowerCase()) return "";
  return ` <span class="t-name" title="the name this seller publishes">${esc(name)}</span>`;
}

/** "N paid" after the tool count when only part of a seller's catalog is
 *  priced, so a free-heavy catalog is not read as a paid one. */
function paidMark(r) {
  if (r.paid == null) return "";
  return ` <span class="t-paid" title="${esc(String(r.paid))} of these tools are priced; the rest are free">${esc(String(r.paid))} paid</span>`;
}

/** "+N" after the tool count when N sibling hosts settling to the same wallet
 *  were collapsed into this row, so they are disclosed rather than hidden. */
function extraMark(r) {
  const n = Number(r.extra) || 0;
  if (n <= 0) return "";
  return ` <span class="t-more" title="+${n} more endpoint${n === 1 ? "" : "s"} on this seller, collapsed into this row">+${n}</span>`;
}
/** Dense roster. Every row is rendered: the windowing in the behaviour script
 *  hides rows it is not showing, so search, sort and deep links keep working
 *  with the script absent or broken. Rows carry their own numbers as data-*
 *  so the script never re-derives a figure the server already computed. */
/** A row's link: its own `href` when that is a path or query on this site or
 *  an http(s) address; anything else (another scheme, a protocol-relative
 *  address) is dropped for the row's seller link. */
export function rosterHref(r) {
  const own = typeof r?.href === "string" ? r.href.trim() : "";
  const safe = /^https?:\/\//i.test(own) || /^[/?#](?![/\\])/.test(own);
  return safe ? own : `?seller=${encodeURIComponent(r?.host ?? "")}#detail`;
}
export function terminalRoster(rows = [], selectedHost = null, { measured = true } = {}) {
  if (!rows.length) return `<div class="t-empty">no sellers indexed on this rail yet</div>`;
  const maxCalls = Math.max(maxOf(rows.filter((r) => !r.local).map((r) => Number(r.calls) || 0)), 1);
  // The host row is pinned and labelled, never ranked: it carries no rank
  // number, its on-chain figures are marked as including our own runs, and
  // the ranks count the other sellers only.
  let rank = 0;
  const body = rows.map((r, i) => {
    const sel = selectedHost && r.host === selectedHost;
    const share = r.local ? 0 : Math.round(((Number(r.calls) || 0) / maxCalls) * 100);
    const n = r.local ? "host" : String(++rank).padStart(3, "0");
    return `<a class="t-row${sel ? " is-sel" : ""}" role="row" tabindex="${sel || (!selectedHost && i === 0) ? 0 : -1}"
       href="${esc(rosterHref(r))}"
       data-t-row data-host="${esc(r.host)}" data-calls="${Number(r.calls) || 0}" data-usd="${Number(r.usd) || 0}"
       data-buyers="${Number(r.buyers) || 0}" data-tools="${Number(r.tools) || 0}" data-idx="${i}"
       ${sel ? 'aria-current="true"' : ""}>
      <span class="t-c t-c-n" role="cell">${n}</span>
      <span class="t-c t-c-host" role="cell"><span class="t-dot${r.routable ? " is-on" : ""}" aria-hidden="true"></span><span class="t-host" title="${esc(r.host)}">${esc(r.host)}</span>${r.local ? ` <span class="t-own" title="on-chain figures for our own wallet, our own canary and volume runs included">ours, own runs incl.</span>` : ""}${nameMark(r)}${rowMarks(r)}</span>
      <span class="t-c t-c-num" role="cell">${measured ? num(r.calls) : "-"}</span>
      <span class="t-c t-c-num" role="cell">${measured ? esc(compactUsd(r.usd)) : "-"}</span>
      <span class="t-c t-c-num" role="cell">${measured ? num(r.buyers) : "-"}</span>
      <span class="t-c t-c-num" role="cell">${num(r.tools)}${paidMark(r)}${extraMark(r)}</span>
      <span class="t-c t-c-bar" role="cell" aria-hidden="true"><i style="width:${share}%"></i></span>
    </a>`;
  }).join("");
  return `<div class="t-table" role="table" aria-label="Sellers on this rail" data-t-roster>
      <div class="t-head" role="row">
        <span class="t-c t-c-n" role="columnheader">#</span>
        <span class="t-c t-c-host" role="columnheader">SELLER</span>
        <span class="t-c t-c-num" role="columnheader" data-t-sort="calls">CALLS</span>
        <span class="t-c t-c-num" role="columnheader" data-t-sort="usd">VOLUME</span>
        <span class="t-c t-c-num" role="columnheader" data-t-sort="buyers">BUYERS</span>
        <span class="t-c t-c-num" role="columnheader" data-t-sort="tools">TOOLS</span>
        <span class="t-c t-c-bar" role="columnheader"><span class="t-sr">Calls as a share of the top seller's</span></span>
      </div>
      <div class="t-body" role="rowgroup" data-t-body>${body}</div>
    </div>`;
}

/** Status bar. Reports what the page actually knows, including what it does
 *  NOT know: a capped scan says "floor", an unavailable one says so, and
 *  neither is dressed up as a measurement. */
/** "400 of 1,234" when the rendered roster is a capped page of a longer one,
 *  the bare count when it is the whole roster. */
export function shownOfTotal(shown, total) {
  const t = Number(total);
  return Number.isFinite(t) && t > Number(shown) ? `${num(shown)} of ${num(t)}` : num(shown);
}

export function terminalStatusBar({ chainName, asset, sellerCount, totalSellers = null, hostTag = "", activity, scanned, scopeLabel }) {
  const state = !activity || activity.error ? { k: "warn", t: "SCAN UNAVAILABLE" }
    : activity.truncated ? { k: "warn", t: "SCAN CAPPED / FLOOR" }
    : { k: "ok", t: "SCAN COMPLETE" };
  const cells = [
    `<span class="t-st-cell"><span class="t-label">NETWORK</span>${esc(chainName || "")}</span>`,
    `<span class="t-st-cell"><span class="t-label">ASSET</span>${esc(asset || "USDC")}</span>`,
    `<span class="t-st-cell"><span class="t-label">SELLERS</span>${shownOfTotal(sellerCount, totalSellers)}${esc(hostTag)}</span>`,
    `<span class="t-st-cell"><span class="t-label">SCOPE</span>${esc(scopeLabel || "")}</span>`,
    `<span class="t-st-cell t-${state.k}"><span class="t-st-led" aria-hidden="true"></span>${esc(state.t)}</span>`,
    scanned ? `<span class="t-st-cell"><span class="t-label">WINDOW</span>${esc(scanned)}</span>` : "",
    `<span class="t-st-cell t-st-hint"><kbd>?</kbd> keyboard shortcuts</span>`,
  ].filter(Boolean);
  // On a phone the cells are two to a row (the shortcut hint is hidden there); an odd last cell takes its row.
  const odd = (cells.length - 1) % 2 === 1;
  return `<div class="t-status${odd ? " t-status-odd" : ""}" role="status" aria-live="polite" data-t-status>${cells.join("")}</div>`;
}

/** Keyboard help. Server-rendered and hidden, so the shortcuts are in the DOM
 *  (and findable, and translatable) rather than built by the script. */
export function terminalHelp() {
  const keys = [
    ["j / ↓", "next seller"], ["k / ↑", "previous seller"],
    ["g / G", "first / last"], ["/", "search the roster"],
    ["Enter", "open the selected seller"], ["1-6", "sort by that column"],
    ["t", "switch theme"], ["Esc", "clear search or close this"], ["?", "show or hide this"],
  ];
  return `<div class="t-help" data-t-help hidden role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
      <div class="t-help-box">
        <div class="t-help-h"><span class="t-label">KEYBOARD</span><button type="button" class="t-help-x" data-t-help-close aria-label="Close">×</button></div>
        <dl>${keys.map(([k, d]) => `<div><dt><kbd>${esc(k)}</kbd></dt><dd>${esc(d)}</dd></div>`).join("")}</dl>
      </div>
    </div>`;
}

/** The metric block for whichever seller is in scope. */
export function terminalMetrics(activity, scopeLabel, noteText) {
  if (!activity || activity.error || !Array.isArray(activity.buckets) || !activity.buckets.length) {
    return `<div class="t-panel"><div class="t-panel-h"><span class="t-label">ACTIVITY</span><span class="t-label t-dim">${esc(scopeLabel)}</span></div>
      <div class="t-empty">${esc(noteText || "activity scan unavailable for this seller")}</div></div>`;
  }
  const truncated = !!activity.truncated;
  const b = observedSlice(activity.buckets, truncated);
  const t = activity.totals || {};
  const floor = truncated ? "+" : "";
  const known = !truncated;
  const span = truncated
    ? `${esc(scopeLabel)} · ${b.length}D OF ${esc(activity.days)}D SCANNED`
    : `${esc(scopeLabel)} · ${esc(activity.days)}D`;
  return `<div class="t-panel">
      <div class="t-panel-h"><span class="t-label">ACTIVITY</span><span class="t-label t-dim">${span}</span></div>
      <div class="t-metrics">
        ${metric("TRANSACTIONS", num(t.tx) + floor, b.map((x) => x.tx), { known })}
        ${metric("VOLUME", compactUsd(t.usd) + floor, b.map((x) => x.usd), { known })}
        ${metric("BUYERS", num(t.buyers) + floor, b.map((x) => x.buyers), { known })}
      </div>
      ${noteText ? `<div class="t-note">${esc(noteText)}</div>` : ""}
    </div>`;
}

// The stylesheet. Served inline in the page's own stylesheet, which the page
// policy names by hash (src/style-hash.js); script-src does not allow inline
// script, which is why the behaviour lives in a real file under assets/js.
export const TERMINAL_CSS = `
.t-wrap{--t-row-h:44px;background:var(--t-bg);color:var(--t-ink);border:1px solid var(--t-rule);font-family:var(--font-mono);font-size:var(--fs-xs);line-height:1.35;font-variant-numeric:tabular-nums;font-feature-settings:"tnum" 1,"zero" 1;}
.t-label{font-size:var(--fs-2xs);letter-spacing:.10em;color:var(--t-ink-faint);text-transform:uppercase;}
.t-dim{color:var(--t-ink-dim);}
.t-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;}
.t-up{color:var(--t-up);} .t-down{color:var(--t-down);} .t-flat,.t-na{color:var(--t-ink-dim);}
.t-ok{color:var(--t-up);} .t-warn{color:var(--t-warn);}

/* Ticker */
.t-ticker{overflow-x:auto;border-bottom:1px solid var(--t-rule);background:var(--t-panel);padding:var(--sp-1) var(--sp-3);scrollbar-width:thin;}
.t-ticker-rail{display:inline-flex;white-space:nowrap;}
.t-tick{display:inline-flex;align-items:baseline;gap:var(--sp-1);padding:0 var(--sp-3h);border-right:1px solid var(--t-rule);}
.t-tick b{font-weight:600;color:var(--t-ink);}
.t-tick-v{color:var(--t-ink-dim);} .t-tick-d{font-size:var(--fs-2xs);}


/* Grid */
.t-grid{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);gap:var(--sp-0h);background:var(--t-rule);}
.t-col{background:var(--t-bg);min-width:0;display:flex;flex-direction:column;}
.t-panel{border-bottom:1px solid var(--t-rule);background:var(--t-panel);}
.t-panel-h{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-2);padding:var(--sp-2) var(--sp-2);border-bottom:1px solid var(--t-rule);background:var(--t-panel-2);}

/* Roster */
.t-toolbar{display:flex;align-items:center;gap:var(--sp-2);padding:var(--sp-1) var(--sp-2);border-bottom:1px solid var(--t-rule);background:var(--t-panel-2);}
.t-search{flex:1;min-width:0;background:var(--t-bg);border:1px solid var(--t-rule-2);color:var(--t-ink);font:inherit;padding:var(--sp-1) var(--sp-2);border-radius:var(--radius);}
.t-search:focus{outline:2px solid var(--t-sel-edge);outline-offset:-1px;}
.t-search::placeholder{color:var(--t-ink-faint);}
.t-count{color:var(--t-ink-faint);font-size:var(--fs-2xs);white-space:nowrap;}
.t-table{display:flex;flex-direction:column;min-height:0;flex:1;}
.t-head,.t-row{display:grid;grid-template-columns:34px minmax(0,1fr) 68px 72px 58px 92px 52px;align-items:center;gap:var(--sp-2);padding:0 var(--sp-2);}
.t-head{height:24px;border-bottom:1px solid var(--t-rule-2);background:var(--t-panel-2);position:sticky;top:0;z-index:1;}
.t-head .t-c{font-size:var(--fs-2xs);letter-spacing:.09em;color:var(--t-ink-faint);text-transform:uppercase;}
.t-head [data-t-sort]{cursor:pointer;user-select:none;}
.t-head [data-t-sort]:hover,.t-head [data-t-sort].is-sorted{color:var(--t-cyan);}
.t-body{overflow-y:auto;max-height:min(58vh,620px);scrollbar-width:thin;}
.t-row{height:var(--t-row-h);text-decoration:none;color:var(--t-ink);border-bottom:1px solid var(--t-grid);}
/* Zebra: with the behaviour script off, rows sit in DOM order and nth-child
   is correct. Once the script sorts or filters, DOM position no longer equals
   visible position, so it stamps .is-odd and the table gets data-t-js - the
   two rules are mutually exclusive rather than one overriding the other. */
.t-table:not([data-t-js]) .t-row:nth-child(2n){background:var(--t-panel-2);}
.t-table[data-t-js] .t-row.is-odd{background:var(--t-panel-2);}
.t-row.is-cursor{box-shadow:inset 2px 0 0 var(--t-violet);}
.t-row.is-sel.is-cursor{box-shadow:inset 2px 0 0 var(--t-sel-edge),inset 0 0 0 1px var(--t-sel-edge);}
.t-row:hover{background:var(--t-sel);}
.t-row:focus-visible{outline:2px solid var(--t-sel-edge);outline-offset:-2px;}
.t-row.is-sel{background:var(--t-sel);box-shadow:inset 2px 0 0 var(--t-sel-edge);}
.t-c{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.t-c-n{color:var(--t-ink-faint);font-size:var(--fs-2xs);}
.t-c-host{display:flex;align-items:center;gap:var(--sp-1);min-width:0;}
/* A row is two lines: the seller's name and labels across the whole row, then
   its figures under their headings. A name too long for the row ends in an
   ellipsis; the labels beside it never shrink. */
.t-row{grid-template-rows:20px 18px;align-content:center;row-gap:0;}
.t-row .t-c-n{grid-row:1;}
.t-row .t-c-host{grid-column:2/-1;grid-row:1;}
.t-row .t-c:nth-child(3){grid-column:3;}
.t-row .t-c:nth-child(4){grid-column:4;}
.t-row .t-c:nth-child(5){grid-column:5;}
.t-row .t-c:nth-child(6){grid-column:6;}
.t-row .t-c:nth-child(7){grid-column:7;}
.t-row .t-c-num,.t-row .t-c-bar{grid-row:2;}
.t-host{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;}
.t-own{flex:none;color:var(--t-ink-faint);font-size:var(--fs-2xs);white-space:nowrap;}
.t-mark{flex:none;color:var(--t-ink-faint);font-size:var(--fs-2xs);letter-spacing:.06em;border:1px solid var(--t-rule-2);padding:0 var(--sp-1);white-space:nowrap;}
.t-mark.is-on{color:var(--t-up);border-color:var(--t-up);}
.t-more{color:var(--t-ink-faint);font-size:var(--fs-2xs);}
.t-name{flex:0 100 auto;color:var(--t-ink-faint);font-size:var(--fs-2xs);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:14ch;}
.t-paid{color:var(--t-ink-faint);font-size:var(--fs-2xs);white-space:nowrap;}
.t-c-num{text-align:right;}
.t-dot{width:5px;height:5px;flex:0 0 5px;border-radius:50%;background:var(--t-rule-2);}
.t-dot.is-on{background:var(--t-up);}
.t-c-bar{background:var(--t-grid);height:6px;}
.t-c-bar i{display:block;height:6px;background:var(--t-cyan);opacity:.65;}

/* Metrics */
.t-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--sp-0h);background:var(--t-rule);}
.t-metric{background:var(--t-panel);padding:var(--sp-2) var(--sp-2) var(--sp-2);min-width:0;}
.t-metric-h{display:flex;align-items:baseline;justify-content:space-between;gap:var(--sp-1);}
.t-delta{font-size:var(--fs-2xs);}
.t-metric-v{font-size:var(--fs-xl);font-weight:600;letter-spacing:-.01em;color:var(--t-ink);margin:var(--sp-0h) 0 var(--sp-0h);}
.t-metric-n{font-size:var(--fs-2xs);color:var(--t-ink-faint);margin-top:var(--sp-0h);}
.t-spark{display:block;width:100%;height:30px;color:inherit;}
.t-spark-l{fill:none;stroke:currentColor;stroke-width:1.25;vector-effect:non-scaling-stroke;}
.t-spark-a{fill:currentColor;opacity:.13;stroke:none;}
.t-note{padding:var(--sp-2) var(--sp-2);font-size:var(--fs-2xs);color:var(--t-ink-faint);border-top:1px solid var(--t-rule);}
.t-empty{padding:var(--sp-4) var(--sp-2);color:var(--t-ink-dim);font-family:var(--font-body);}

/* Status bar */
.t-status{display:flex;flex-wrap:wrap;align-items:center;gap:0;border-top:1px solid var(--t-rule);background:var(--t-panel-2);}
.t-st-cell{display:flex;align-items:center;gap:var(--sp-1);padding:var(--sp-1) var(--sp-3);border-right:1px solid var(--t-rule);font-size:var(--fs-2xs);white-space:nowrap;}
.t-st-cell .t-label{margin:0;}
.t-st-hint{margin-left:auto;border-right:0;color:var(--t-ink-faint);}
@media (max-width:900px){.t-st-hint{display:none;}.t-status{display:grid;grid-template-columns:repeat(3,auto);}}
@media (max-width:600px){.t-status{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));}.t-status-odd>.t-st-cell:nth-last-child(2){grid-column:1/-1;}}
.t-st-led{width:6px;height:6px;border-radius:50%;background:currentColor;}
.t-status kbd,.t-help kbd{font:inherit;font-size:var(--fs-2xs);border:1px solid var(--t-rule-2);padding:0 var(--sp-1);color:var(--t-ink-dim);}

/* Help */
.t-help[hidden]{display:none;}
.t-help{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:var(--sp-4h);}
.t-help-box{background:var(--t-panel);border:1px solid var(--t-rule-2);max-width:380px;width:100%;font-family:var(--font-mono);color:var(--t-ink);}
.t-help-h{display:flex;align-items:center;justify-content:space-between;padding:var(--sp-2) var(--sp-2);border-bottom:1px solid var(--t-rule);background:var(--t-panel-2);}
.t-help-x{background:none;border:0;color:var(--t-ink-dim);font-size:var(--fs-lg);line-height:1;cursor:pointer;padding:0 var(--sp-0h);}
.t-help dl{margin:0;padding:var(--sp-1) var(--sp-2) var(--sp-2);}
.t-help dl>div{display:flex;gap:var(--sp-2);padding:var(--sp-0h) 0;font-size:var(--fs-xs);}
.t-help dt{margin:0;flex:0 0 78px;} .t-help dd{margin:0;color:var(--t-ink-dim);}

@media (max-width: 860px){
  .t-grid{grid-template-columns:minmax(0,1fr);}
  .t-head,.t-row{grid-template-columns:28px minmax(0,1fr) 60px 64px 46px;}
  .t-head .t-c:nth-child(6),.t-row .t-c:nth-child(6),.t-head .t-c:nth-child(7),.t-row .t-c:nth-child(7){display:none;}
  .t-metrics{grid-template-columns:minmax(0,1fr);}
  .t-body{max-height:44vh;}
}
@media (max-width:600px){.t-name{display:none;}}`;

/** Assemble the terminal for one chain page. */
// `totalSellers`: the roster's full length when `rows` is a capped page of it.
// `measured`: false when per-seller settlements are not measured on this rail,
// so the CALLS / VOLUME / BUYERS cells read "-" rather than a zero.
export function marketTerminalHtml({ chainName = "", asset = "USDC", rows = [], totalSellers = null, measured = true, selectedHost = null, activity = null, scopeLabel = "THIS HOST", noteText = "", ticker = [] } = {}) {
  // `totalSellers` counts other sellers only (the host is in no seller count),
  // so the shown figure counts other sellers too and the host row is named.
  const others = rows.filter((r) => !r.local).length;
  const hostTag = rows.some((r) => r.local) ? " + this host" : "";
  const countText = `${shownOfTotal(others, totalSellers)}${hostTag}`;
  return `<section class="t-wrap" data-t-terminal aria-label="Market terminal">
    ${terminalTicker(ticker)}
    <div class="t-grid">
      <div class="t-col">
        <div class="t-toolbar">
          <span class="t-label">SELLERS</span>
          <input class="t-search" type="search" data-t-search placeholder="filter hosts" aria-label="Filter sellers by host" autocomplete="off" spellcheck="false">
          <span class="t-count" data-t-count>${countText}</span>
        </div>
        ${terminalRoster(rows, selectedHost, { measured })}
      </div>
      <div class="t-col" id="detail">
        ${terminalMetrics(activity, scopeLabel, noteText)}
      </div>
    </div>
    ${terminalStatusBar({ chainName, asset, sellerCount: others, totalSellers, hostTag, activity, scopeLabel, scanned: activity && !activity.error ? `${activity.days}D` : "" })}
    ${terminalHelp()}
  </section>`;
}
