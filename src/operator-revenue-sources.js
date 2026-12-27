// Operator page: revenue by payment source (/__operator/revenue-by-source),
// the HTML view of /__operator/revenue-by-source.json (src/revenue-sources.js).
// Operator only, never indexed: no public surface carries the breakdown.
//
// A chain that carries per-asset sub-rows (`byAsset`, e.g. Robinhood Chain:
// USDG and CASHCAT) is a details/summary element, so it expands with no
// script; every other chain is a plain row. A non-dollar token's sub-row shows
// its token amount beside its dollars at sale.
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";

const usd = (v) => `$${(Number(v) || 0).toFixed(4)}`;
const row = (name, sales, amount, extra = "") =>
  `<span class="rs-name">${name}</span><span class="rs-num">${esc(sales)}</span><span class="rs-num">${esc(amount)}</span><span class="rs-extra">${extra}</span>`;

function assetRow(a) {
  const token = a.tokenAmount !== undefined ? `${esc(a.tokenAmount)} ${esc(a.asset)}, dollars ${esc(a.usdBasis || "at sale")}` : "";
  return `<div class="rs-row rs-asset">${row(esc(a.asset), a.sales, usd(a.usd), token)}</div>`;
}

function chainRow(c) {
  const label = `${esc(c.name)}${c.asset ? ` <span class="rs-dim">${esc(c.asset)}</span>` : ""}`;
  const token = c.tokenAmount !== undefined ? `${esc(c.tokenAmount)} ${esc(c.asset)}, dollars ${esc(c.usdBasis || "at sale")}` : "";
  if (Array.isArray(c.byAsset) && c.byAsset.length) {
    return `<details class="rs-chain"><summary class="rs-row">${row(label, c.sales, usd(c.usd), `${esc(c.byAsset.length)} assets`)}</summary>${c.byAsset.map(assetRow).join("")}</details>`;
  }
  return `<div class="rs-row rs-sub">${row(label, c.sales, usd(c.usd), token)}</div>`;
}

function sourceBlock(s) {
  const parts = [];
  for (const c of s.byChain || s.byNetwork || []) parts.push(chainRow(c));
  if (s.reports) parts.push(`<div class="rs-row rs-sub">${row("Reports", s.reports.sales, usd(s.reports.usd))}</div>`, `<div class="rs-row rs-sub">${row("Subscriptions", s.subscriptions.sales, usd(s.subscriptions.usd))}</div>`);
  if (s.packsSold) parts.push(`<div class="rs-row rs-sub">${row("Packs sold", s.packsSold.sales, usd(s.packsSold.usd), "shown, not added")}</div>`);
  if (s.source === "seller-ads" && "netUsd" in s) {
    const sub = (...r) => parts.push(`<div class="rs-row rs-sub">${row(...r)}</div>`);
    if (s.refundsSent) {
      sub("Refunds sent", s.refundsSent.count, `-${usd(s.refundsSent.usd)}`, "shown, not in the total");
      if (s.takenByBanksUsd > 0) sub("Taken back by banks", "", `-${usd(s.takenByBanksUsd)}`, "shown, not in the total");
      sub("Net", "", s.netUsd < 0 ? `-${usd(-s.netUsd)}` : usd(s.netUsd));
      sub("Free ads", s.freeAds.count, usd(0), "a count, not sales");
    } else sub("Refunds and net", "", "unknown", "the ads' records could not be read");
  }
  return `<div class="rs-row rs-source">${row(esc(s.label), s.sales, usd(s.usd))}</div>${parts.join("")}`;
}

function windowBlock(title, w) {
  if (!w || !Array.isArray(w.sources)) return "";
  return `<section class="rs-win"><h2 class="rs-h2">${esc(title)}</h2>
  <div class="rs-row rs-head">${row("Source", "Sales", "USD")}</div>
  ${w.sources.map(sourceBlock).join("")}
  <div class="rs-row rs-total">${row("Total", w.sales, usd(w.usd))}</div></section>`;
}

/** The page, from salesBySource's answer ({ allTime, recent }). */
export function operatorRevenueSourcesPage(baseUrl, bySource) {
  const b = bySource || {};
  const extraCss = `
.rs-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.rs-h2{font-family:var(--font-mono);font-size:var(--fs-xs);text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:var(--sp-6) 0 var(--sp-2)}
.rs-p{color:var(--muted);font-size:var(--fs-md);line-height:1.55;margin:0 0 var(--sp-2)}
.rs-p a{color:var(--accent)}
.rs-win{background:var(--panel);border:1px solid var(--hairline);border-radius:var(--radius);}
.rs-h2 + .rs-row{border-top:0}
.rs-row{display:grid;grid-template-columns:minmax(0,2fr) 80px 110px minmax(0,2fr);gap:var(--sp-3);padding:var(--sp-2) var(--sp-3h);border-top:1px solid var(--panel-rule);font-size:var(--fs-sm);color:var(--on-panel)}
.rs-num{font-family:var(--font-mono);text-align:right}
.rs-extra,.rs-dim{color:var(--on-panel-dim);font-size:var(--fs-xs)}
.rs-head{font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.04em;color:var(--on-panel-dim);background:var(--ink-panel)}
.rs-source{font-weight:600}
.rs-sub .rs-name,.rs-chain>summary .rs-name{padding-left:var(--sp-4)}
.rs-asset .rs-name{padding-left:var(--sp-7)}
.rs-chain>summary{cursor:pointer;list-style:none}
.rs-chain>summary::-webkit-details-marker{display:none}
.rs-chain>summary .rs-name::before{content:"+ ";color:var(--accent);font-family:var(--font-mono)}
.rs-chain[open]>summary .rs-name::before{content:"- "}
.rs-total{font-weight:600;background:var(--ink-panel)}
@media(max-width:600px){.rs-row{grid-template-columns:minmax(0,1fr) 50px 90px}.rs-extra{grid-column:1/-1}}
`;
  const body = `
<div class="rs-wrap">
  <h1 class="ml-h1-display rs-h1">Revenue by payment source</h1>
  <p class="rs-p">${esc(b.allTime?.note || "")} ${esc(b.allTime?.creditsNote || "")}${b.allTime?.sellerAdsNote ? ` ${esc(b.allTime.sellerAdsNote)}` : ""}</p>
  <p class="rs-p"><a href="/__operator">Back to operator</a> &middot; <a href="/__operator/revenue-by-source.json">JSON</a></p>
  ${windowBlock(`Last ${b.recent?.days ?? 30} days`, b.recent)}
  ${windowBlock("All time", b.allTime)}
</div>
${ledgerFooterCompact()}`;
  return ledgerShell({
    title: "Operator · Revenue by source - Agent402",
    description: "Agent402 operator dashboard - revenue by payment source.",
    canonical: `${baseUrl}/__operator/revenue-by-source`,
    baseUrl,
    activePath: "__none__",
    extraCss,
    body,
  });
}
