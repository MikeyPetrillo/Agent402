// /proof - receipts for the metered tier: the settled amount next to the
// quoted ceiling (our own canary row with its settle transaction), so "you pay for what the model
// used, under a price you saw first" is a fact anyone can check on-chain
// rather than a sentence on /docs#why.
//
// Privacy posture, same as /api/revenue/mpp: aggregates plus ONE latest
// external row and ONE latest internal (daily canary) row. No payer, no
// per-call feed. The internal row is labelled as ours in the copy.
import { isHostedService } from "./operator-identity.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { standingBand } from "./standing.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { barChart, CHART_CSS } from "./svg-charts.js";

import { REPO_URL } from "./repo-link.js";
const EXPLORER = {
  base: (h) => `https://basescan.org/tx/${h}`,
  polygon: (h) => `https://polygonscan.com/tx/${h}`,
  arbitrum: (h) => `https://arbiscan.io/tx/${h}`,
  optimism: (h) => `https://optimistic.etherscan.io/tx/${h}`,
  avalanche: (h) => `https://snowtrace.io/tx/${h}`,
  celo: (h) => `https://celoscan.io/tx/${h}`,
  solana: (h) => `https://solscan.io/tx/${h}`,
  tempo: (h) => `https://explore.tempo.xyz/tx/${h}`,
};
export function txLink(network, tx) {
  if (!tx) return null;
  const f = EXPLORER[String(network || "").toLowerCase()];
  return f ? f(tx) : null;
}

/** One money format for the page: 2 decimals from $1, up to 4 decimals from
 *  $0.01, and 4 significant digits below $0.01 so a sub-cent figure keeps its
 *  real precision ($0.001215, not $0.00). Never fewer than 2 decimals. */
export function proofUsd(n) {
  if (n == null || !Number.isFinite(Number(n))) return "n/a";
  const v = Number(n);
  const a = Math.abs(v);
  let t = a >= 1 ? v.toFixed(2) : a >= 0.01 ? v.toFixed(4) : a === 0 ? "0.00" : Number(v.toPrecision(4)).toFixed(12);
  if (t.includes(".")) t = t.replace(/0+$/, "");
  const [i, d = ""] = t.split(".");
  return `$${i}.${d.padEnd(2, "0")}`;
}
const usd = proofUsd;
const pct = (settled, quoted) => (quoted ? `${Math.round((settled / quoted) * 100)}%` : "n/a");

// "NAME (who it is)": the name stays a one-line label, the parenthetical reads as a line of prose under it.
function labelHtml(label) {
  const m = String(label).match(/^([^(]+?) \((.+)\)$/);
  return m ? `${esc(m[1])}<span style="display:block;font-family:var(--font-body);font-size:var(--fs-sm);color:var(--muted);margin-top:var(--sp-0h);">${esc(m[2])}</span>` : esc(label);
}
function rowHtml(label, side, note) {
  const l = side.latest;
  if (!l) {
    return `<div style="background:var(--card);border:1px solid var(--hairline);padding:var(--sp-5) var(--sp-5);border-radius:var(--radius);">
  <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-2);">${labelHtml(label)}</div>
  <p style="margin:0;color:var(--muted);font-size:var(--fs-base);line-height:1.55;">No settlement recorded yet.${note ? ` ${esc(note)}` : ""}</p>
</div>`;
  }
  const link = txLink(l.network, l.tx);
  const txCell = l.tx ? (link ? `<a href="${esc(link)}" rel="noopener" style="color:var(--ink);word-break:break-all;">${esc(l.tx)}</a>` : `<span style="word-break:break-all;">${esc(l.tx)}</span>`) : l.txWithheld ? `<span style="color:var(--muted);font-family:var(--font-body);">not published: a transaction hash names its payer on chain</span>` : "n/a";
  return `<div style="background:var(--card);border:1px solid var(--hairline);padding:var(--sp-5) var(--sp-5);border-radius:var(--radius);">
  <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-3);">${labelHtml(label)}</div>
  <dl style="display:grid;grid-template-columns:150px 1fr;gap:var(--sp-2) var(--sp-4);margin:0;font-size:var(--fs-base);line-height:1.5;">
    <dt style="color:var(--muted);">quoted ceiling</dt><dd style="margin:0;color:var(--ink);font-family:var(--font-mono);">${esc(usd(l.quoteUsd))}</dd>
    <dt style="color:var(--muted);">settled</dt><dd style="margin:0;color:var(--ink);font-family:var(--font-mono);">${esc(usd(l.settledUsd))}${l.quoteUsd != null ? ` <span style="color:var(--muted);">(${esc(pct(l.settledUsd, l.quoteUsd))} of the ceiling)</span>` : ""}</dd>
    <dt style="color:var(--muted);">network / wire</dt><dd style="margin:0;color:var(--ink);font-family:var(--font-mono);">${esc(l.network || "n/a")} / ${esc(l.wire || l.rail || "n/a")}${l.settledOffChain ? ` <span style="color:var(--muted);">(settled off chain in a Circle Gateway batch; the id is Gateway's)</span>` : ""}</dd>
    <dt style="color:var(--muted);">settle tx</dt><dd style="margin:0;font-family:var(${l.tx ? "--font-mono" : "--font-body"});font-size:var(--fs-sm);">${txCell}</dd>
    <dt style="color:var(--muted);">when</dt><dd style="margin:0;color:var(--ink);font-family:var(--font-mono);">${esc(l.atPrecision === "hour" ? `${l.at.slice(0, 13).replace("T", " ")}:00` : l.at.slice(0, 16).replace("T", " "))} UTC${l.atPrecision === "hour" ? " (to the hour)" : ""}</dd>
  </dl>
  ${note ? `<p style="margin:var(--sp-3h) 0 0;color:var(--muted);font-size:var(--fs-sm);line-height:1.5;">${esc(note)}</p>` : ""}
  <p style="margin:var(--sp-2) 0 0;color:var(--muted);font-size:var(--fs-sm);line-height:1.5;">Aggregate on this side of the ledger: ${side.count} settlement${side.count === 1 ? "" : "s"}, ${esc(usd(side.settledUsd))} settled${side.quotedUsd != null ? ` against ${esc(usd(side.quotedUsd))} quoted (${side.quotedCount} rows carry a quote)` : ""}.</p>
</div>`;
}

/** Settled as a share of the quoted ceiling: the latest settlement and the
 *  running total on each side, each bar against its own ceiling. */
export function proofChartHtml(feed) {
  const rows = [];
  for (const [side, name] of [[feed?.external, "external"], [feed?.internal, isHostedService() ? "our canary" : "internal"]]) {
    const l = side?.latest;
    if (l && Number(l.quoteUsd) > 0 && Number.isFinite(Number(l.settledUsd))) rows.push({ label: `Latest, ${name}`, value: Number(l.settledUsd), of: Number(l.quoteUsd), valueText: pct(Number(l.settledUsd), Number(l.quoteUsd)) });
    if (side && Number(side.quotedUsd) > 0 && Number.isFinite(Number(side.settledUsd))) rows.push({ label: `All, ${name}`, value: Number(side.settledUsd), of: Number(side.quotedUsd), valueText: pct(Number(side.settledUsd), Number(side.quotedUsd)) });
  }
  return barChart({ label: "Settled amount as a share of the quoted ceiling", rows });
}

export function proofPage(baseUrl, feed, standing = null) {
  const canonical = `${baseUrl}/proof`;
  const title = "Receipts: never above the quoted ceiling";
  const description = `The metered model route quotes a ceiling before payment and settles what the call actually used. This page shows the latest settlement next to its quote, plus the aggregate; ${isHostedService(baseUrl) ? "our own canary settlement" : "a settlement from this server's own wallets"} carries its on-chain transaction.`;
  const ext = feed?.external || { count: 0, latest: null };
  const int = feed?.internal || { count: 0, latest: null };
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Docs", "/docs"], ["Receipts", "/proof"]]);
  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <h1 class="ml-h1-display" style="max-width:var(--measure);">Never above the ceiling you saw first.</h1>
    <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-3);">Every call to the metered route (<code>POST /v1/metered/chat/completions</code>) is quoted from its own body before payment.</p>
<p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-3);">A buyer whose client speaks the <code>upto</code> scheme settles what the call used plus the per-request fixed part the quote carries${creditsSalesEnabled() ? ", and a prepaid credits key is debited what the call used" : ""}, never more than the quote; an <code>exact</code> payment settles the quote itself.</p>
<p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);max-width:var(--measure);margin:0;">The ledger records both numbers per settlement. ${isHostedService(baseUrl) ? "Our own canary row" : "The internal row"} links its settle transaction on-chain; an outside buyer's transaction is not listed, because a hash names its payer. Machine-readable: <a href="/api/proof" style="color:var(--ink);">/api/proof</a>.</p>
  </div>
</header>
${standingBand({ ...(standing || {}), eyebrow: "THE MARKET WE INDEX" })}
<section style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-8);display:grid;gap:var(--sp-4h);">
  ${proofChartHtml(feed)}
  ${rowHtml("LATEST EXTERNAL SETTLEMENT (a buyer that is not us)", ext, ext.latest ? "" : "The metered route is new; this row fills in with the first outside buyer's settlement.")}
  ${rowHtml(isHostedService(baseUrl) ? "LATEST INTERNAL SETTLEMENT (our own daily canary, paying with our own wallet)" : "LATEST INTERNAL SETTLEMENT (this server's own wallets)", int, !isHostedService(baseUrl) ? "Payments from the wallets the operator lists as its own are filed as internal, never as revenue." : "Internal by construction: our own test wallet buys this route every day to prove the settle-actual path, and the ledger files it as ours, never as revenue.")}
  <p style="font-size:var(--fs-md);line-height:1.6;color:var(--muted);margin:var(--sp-1) 0 0;">Nothing here identifies a buyer. The rest of the proof lives on <a href="/status" style="color:var(--ink);">/status</a> (uptime observed from outside production), <a href="/revenue" style="color:var(--ink);">/revenue</a> (transactions by rail and wire) and the <a href="${REPO_URL}" style="color:var(--ink);">source</a>.</p>
</section>
${ledgerFooterCompact()}`;
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/proof", body, extraCss: CHART_CSS, robots: undefined, jsonLd: [crumbs.ld] });
}
