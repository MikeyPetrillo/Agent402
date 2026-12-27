// /leaderboard — the public on-chain x402 seller ranking (Aug 2026 revamp).
// Ranked by real Base USDC settled volume, never self-reported traffic.
// Agent402 is excluded from its own ranking (wallet-matched, the same
// mechanism /api/leaderboard's include=external uses) and disclosed
// separately in a dedicated "for comparison" block, so the neutral-index
// claim is checkable rather than asserted.
//
// The pre-revamp page rendered every row in the snapshot unconditionally -
// the same unbounded-roster shape found and fixed on /marketplace (PR #772,
// measured there at 1,125 rows / 56,000px on a single chain). This snapshot
// can hold hundreds of sellers, and /api/leaderboard itself already caps
// free JSON access at top 50 ("nobody choosing a seller needs rank 400" -
// the derived organic/avg-ticket signals are the paid trending product).
// Rendering an unbounded table here would both reproduce the roster bug and
// undercut that existing revenue boundary for free over HTML. Bounded to a
// curated top N instead, with real "raw JSON" and "browse every seller"
// escape hatches for the rest - matches the design's own top=12 live poll.
import { siteOrgLd } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, fmtNum, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { standingBand } from "./standing.js";
import { serveSellerRow } from "./own-copy.js";
import { rankBy, DEFAULTS as LEADERBOARD_DEFAULTS } from "./leaderboard.js";
import { barChart, CHART_CSS } from "./svg-charts.js";
import { hostRowHtml, wideLabel } from "./host-entry.js";

import { leaderboardCadence, cadenceBadge, LEADERBOARD_REFRESH_MS } from "./refresh-cadence.js";
import { proseHtml } from "./prose-html.js";
import { sellerAdMention } from "./seller-ads-copy.js";
const HTML_ROWS = 12;

const fmtUsd = (n) =>
  `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const shortAddr = (a) =>
  typeof a === "string" && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : (a || "-");


/** Top N rows, Agent402 excluded by wallet match (same mechanism as
 * /api/leaderboard's include=external), re-ranked after the filter so ranks
 * stay consecutive - no gap where our own row was removed. Adds avgTicket
 * and organic as computed display columns from the same three real fields
 * every row already carries; neither needs a new aggregation. */
// A human page names a seller as it wrote its name (escaped), from the
// seller-provided envelope; the agent-facing JSON's name is the wallet.
const humanRowName = (r) => (typeof r?.sellerProvided?.name === "string" && r.sellerProvided.name ? r.sellerProvided.name : r?.name);
// The envelope-only row names a seller by its full wallet; a human page shows that as the
// short form. No row links a homepage: an address tied to a wallet is one a seller wrote,
// which any seller can write for another's wallet.
const humanLabel = (r) => { const n = humanRowName(r); const w = String(r?.wallet || ""); return n && n !== w ? n : (w ? `${w.slice(0, 6)}\u2026${w.slice(-4)}` : ""); };
/** The board rows the table ranks: every snapshot row except the host's. */
function boardWithoutHost(snapshot, walletAddress) {
  const board = Array.isArray(snapshot?.leaderboard) ? snapshot.leaderboard : [];
  const self = (walletAddress || "").toLowerCase();
  return self ? board.filter((r) => (r.wallet || "").toLowerCase() !== self) : board;
}
/** The top ten by USDC settled, as bars against the first. */
export function leaderboardChartHtml(snapshot, walletAddress) {
  const top = rankBy(boardWithoutHost(snapshot, walletAddress), "usd").slice(0, 10).filter((r) => Number(r.totalUsd) > 0).map(serveSellerRow);
  return barChart({
    label: "The top sellers by USDC settled in the window",
    rows: top.map((r) => ({ label: humanLabel(r), value: Number(r.totalUsd), valueText: fmtUsd(Number(r.totalUsd)) })),
  });
}
/** How many rows the table ranks from - the honest "of M". */
function rankedBoardSize(snapshot, walletAddress) {
  return boardWithoutHost(snapshot, walletAddress).length;
}

function rankedRows(snapshot, walletAddress, limit = HTML_ROWS) {
  const filtered = boardWithoutHost(snapshot, walletAddress);
  const ranked = rankBy(filtered, "usd").slice(0, limit).map(serveSellerRow);
  return ranked.map((r) => {
    const calls = Number(r.callsSettled) || 0;
    const buyers = Number(r.uniqueBuyers) || 0;
    const total = Number(r.totalUsd) || 0;
    // Buyers per 100 calls - the cheapest read on whether volume came from
    // many wallets or a couple paying themselves. Shown, not folded into a
    // score, per the design's own reasoning: a thousand calls from two
    // wallets should read differently from a thousand from four hundred,
    // and averaging that into one number would hide exactly the thing this
    // column exists to surface.
    const organicRaw = calls ? (buyers / calls) * 100 : 0;
    return {
      rank: String(r.rank ?? "").padStart(2, "0"),
      name: humanRowName(r) && humanRowName(r) !== r.wallet ? humanRowName(r) : null,
      wallet: (Array.isArray(r.wallets) && r.wallets[0]) || r.wallet || "",
      usd: fmtUsd(total),
      calls: fmtNum(calls),
      buyers: fmtNum(buyers),
      avg: calls ? `$${(total / calls).toFixed(4)}` : "·",
      organic: calls ? (organicRaw < 0.01 ? "<0.01" : organicRaw.toFixed(2)) : "·",
      organicBright: organicRaw >= 1,
    };
  });
}


// One section's styles, shared by the Solana and ranked-chain tables.
const SEC_STYLE = "max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;";
const META_STYLE = "margin:var(--sp-2) 0 var(--sp-4);";
const LEDE_STYLE = "font-size:var(--fs-lg);line-height:1.6;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);";
const HEAD_STYLE = "display:grid;grid-template-columns:36px 1fr 100px 80px 64px 78px 64px;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4h);min-width:820px;font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--on-panel-faint);border-bottom:1.5px solid var(--panel-rule-2);white-space:nowrap;";
const FOOT_STYLE = "display:flex;gap:var(--sp-4h);flex-wrap:wrap;margin-top:var(--sp-3h);font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);";

// The Solana board (src/solana-leaderboard.js): the Base table's measures read
// as transfers - USDC received, inbound transfers, distinct buyers, average
// transfer, organic -
// read from the chain per seller payTo with no per-seller cap. Our own payTo is
// left out, as on the Base table. A window the board's history does not yet
// fully cover (a new payTo still backfilling) says so, and so does a scan
// that did not reach every payTo: "not listed" must not read as "nothing settled".
const SOLANA_ROWS = 12;
export function solanaSectionHtml(sol) {
  if (!sol || !Array.isArray(sol.rows)) return "";
  // inboundTransfers is the field's name, set on every row when the board is
  // read (solana-leaderboard.js); the API's callsSettled alias is not read here.
  const transfersOf = (r) => Number(r.inboundTransfers) || 0;
  const rows = sol.rows.filter((r) => !r.self && transfersOf(r) > 0).slice(0, SOLANA_ROWS).map(serveSellerRow);
  const hostOf = (u) => { try { return new URL(u).host; } catch { return String(u || ""); } };
  const body = rows.length ? rows.map((r, i) => {
    // A human page lists the verified origins and then the ones the listings
    // name (from the envelope), each escaped.
    const origins = [...(Array.isArray(r.origins) ? r.origins : []), ...(Array.isArray(r.sellerProvided?.origins) ? r.sellerProvided.origins : [])];
    const first = origins[0] ? hostOf(origins[0]) : "";
    const more = origins.length > 1 ? ` +${origins.length - 1}` : "";
    const name = first ? `<span class="lb-name">${esc(first)}</span>${esc(more)}` : `<span class="lb-name">unnamed seller</span>`;
    const calls = transfersOf(r), buyers = Number(r.uniqueBuyers) || 0, total = Number(r.totalUsd) || 0;
    const organicRaw = calls ? (buyers / calls) * 100 : 0;
    const organic = calls ? (organicRaw < 0.01 ? "<0.01" : organicRaw.toFixed(2)) : "·";
    const partial = r.backfilling ? ` <span class="lb-addr" title="history still loading for this seller">· loading</span>` : "";
    return `<div class="lb-row${i === 0 ? " first" : ""}"><span class="lb-rank">${String(i + 1).padStart(2, "0")}</span><span>${name} <span class="lb-addr">· ${esc(shortAddr(r.payTo))}</span>${partial}</span><span class="lb-usd">${esc(fmtUsd(total))}</span><span class="lb-num">${esc(fmtNum(calls))}</span><span class="lb-buyers">${esc(fmtNum(buyers))}</span><span class="lb-avg">${calls ? esc(`$${(total / calls).toFixed(4)}`) : "·"}</span><span class="lb-organic" style="color:${organicRaw >= 1 ? "var(--on-panel)" : "var(--on-panel-faint)"};">${esc(organic)}</span></div>`;
  }).join("") : `<div class="lb-row"><span></span><span>No Solana seller has received a USDC transfer in this window yet, or the first scan is still running.</span></div>`;
  const win = typeof sol.window === "string" ? sol.window : "7d";
  const notes = [];
  if (sol.scanCoversAll === false && sol.scanCandidates != null) notes.push(`scanned ${fmtNum(sol.scanned)} of ${fmtNum(sol.scanCandidates)} seller payTos`);
  if (sol.windowComplete === false && rows.length) notes.push("history still loading, figures are a floor");
  if (sol.stale) notes.push("stale");
  return `
  <section id="solana" style="${SEC_STYLE}">
    <h2 class="lb-h2" style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0;color:var(--ink);">Solana, ranked by USDC received.</h2>
    <div class="ml-meta" style="${META_STYLE}"><span>${esc(win)} window</span><span>USDC on Solana${notes.length ? `</span><span>${notes.map(esc).join("</span><span>")}` : ""}</span></div>
    <p style="${LEDE_STYLE}">Every inbound USDC transfer into each seller's Solana payTo, read from the chain. Unlike the Base table there is no price match and no per-call ceiling, so a transfer here may be a tool call or any other payment: these are transfers, not calls. A buyer is the wallet whose USDC paid, and transfers a seller sends itself are excluded.</p>
    <div class="lb-scroll" style="border:1px solid var(--hairline);background:var(--panel);overflow-x:auto;border-radius:var(--radius);">
      <div class="lb-head" style="${HEAD_STYLE}"><span>#</span><span>seller · payTo</span><span style="text-align:right;">usdc received</span><span style="text-align:right;">transfers</span><span style="text-align:right;">buyers</span><span style="text-align:right;">avg transfer</span><span style="text-align:right;">organic</span></div>
      ${body}
    </div>
    <div style="${FOOT_STYLE}">
      <span>organic = buyers per 100 transfers</span>
      <a href="/api/solana-leaderboard?window=${esc(win)}" class="ml-tap" style="color:var(--accent);text-decoration:none;">raw JSON →</a>
    </div>
  </section>`;
}

// A ranked EVM chain's board (src/evm-chain-boards.js, Celo today): the Base
// table's rows and measures, read from that chain's USDC transfers into the
// payTos our crawl knows there, by the same per-call and price-match rules.
// This server's own wallets are left out of that scan, so no row is ours. A
// partial scan says so; before the first rebuild the section says it is
// still running. Nothing renders while the chain's board is switched off.
export function rankedChainSectionHtml(board) {
  if (!board || !Array.isArray(board.leaderboard)) return "";
  const key = String(board.chain || "");
  const chainName = String(board.chainName || key);
  const settled = { leaderboard: board.leaderboard.filter((r) => Number(r?.callsSettled) > 0) };
  const rows = rankedRows(settled, null);
  const ranked = boardWithoutHost(board, null).length;
  const body = rows.length ? rows.map((r) => `<div class="lb-row${r.rank === "01" ? " first" : ""}"><span class="lb-rank">${esc(r.rank)}</span><span>${r.name ? `<span class="lb-name">${esc(r.name)}</span> ` : ""}<span class="lb-addr">· ${esc(shortAddr(r.wallet))}</span></span><span class="lb-usd">${esc(r.usd)}</span><span class="lb-num">${esc(r.calls)}</span><span class="lb-buyers">${esc(r.buyers)}</span><span class="lb-avg">${esc(r.avg)}</span><span class="lb-organic" style="color:${r.organicBright ? "var(--on-panel)" : "var(--on-panel-faint)"};">${esc(r.organic)}</span></div>`).join("")
    : `<div class="lb-row"><span></span><span>${board.warming ? "The first scan of this chain is still running." : `No ${esc(chainName)} seller has settled a call in this window yet.`}</span></div>`;
  const win = typeof board.windowLabel === "string" && board.windowLabel ? board.windowLabel : "7d";
  const notes = [];
  if (!board.warming) notes.push(`${fmtNum(ranked)} sellers read`);
  if (board.partial) notes.push("partial scan, figures are a floor");
  if (board.sellersSampled) notes.push("a sample of known sellers");
  const id = key.replace(/[^a-z0-9-]/g, "") || "chain";
  return `
  <section id="${esc(id)}" style="${SEC_STYLE}">
    <h2 class="lb-h2" style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0;color:var(--ink);">${esc(chainName)}, ranked by USDC settled.</h2>
    <div class="ml-meta" style="${META_STYLE}"><span>${esc(win)} window</span><span>USDC on ${esc(chainName)}${notes.length ? `</span><span>${notes.map(esc).join("</span><span>")}` : ""}</span></div>
    <p style="${LEDE_STYLE}">The sellers our crawl knows with a ${esc(chainName)} payTo, ranked by USDC settled into it on ${esc(chainName)} and counted by the same per-call rules as the Base table. Our own wallets are not read on this chain.</p>
    <div class="lb-scroll" style="border:1px solid var(--hairline);background:var(--panel);overflow-x:auto;border-radius:var(--radius);">
      <div class="lb-head" style="${HEAD_STYLE}"><span>#</span><span>seller · payTo</span><span style="text-align:right;">usdc settled</span><span style="text-align:right;">calls</span><span style="text-align:right;">buyers</span><span style="text-align:right;">avg ticket</span><span style="text-align:right;">organic</span></div>
      <div style="min-width:820px;">${body}</div>
    </div>
    <div style="${FOOT_STYLE}">
      <span>organic = distinct buyers per 100 calls</span>
      <a href="/api/leaderboard?chain=${esc(encodeURIComponent(key))}" class="ml-tap" style="color:var(--accent);text-decoration:none;">raw JSON →</a>
    </div>
  </section>`;
}

export function ledgerLeaderboardPage(baseUrl, snapshot, { stats, walletAddress, host = null, standing = null, solana = null, self = null, celo = null } = {}) {
  const board = Array.isArray(snapshot?.leaderboard) ? snapshot.leaderboard : [];
  const hasData = board.length > 0;
  const windowLabel = snapshot?.windowLabel || "24h";
  const scannedSellers = snapshot?.scannedSellers ?? 0;

  // Honesty flag from the scan pipeline (src/leaderboard.js#runLeaderboard):
  // a subset of block-range chunks failed, so this snapshot under-covers the
  // window rather than fully covering it. Never hide this - it's the
  // difference between "no revenue" and "revenue we couldn't see".
  const partialNote = snapshot?.partial
    ? `Partial scan - ${snapshot.windowNote || "some block ranges were unavailable"}; totals are a floor, not the full window.`
    : "";

  const rows = rankedRows(snapshot, walletAddress);

  // Our own row reads the SALES LEDGER's external classification (`self`,
  // built in server.js from externalByNetwork and mppSales), never the
  // lifetime /api/stats counters: those include settlements our own canary
  // and volume wallets paid, which the caption below says are excluded.
  const served = stats?.toolCallsServed || {};
  const selfPow = fmtNum(served.viaProofOfWork);
  const selfRails = self && Number.isFinite(Number(self.railsOffered)) ? `${fmtNum((self.railsWithOutside || []).length)} of ${fmtNum(self.railsOffered)}` : null;
  const selfMpp = self && Number.isFinite(Number(self.mppExternal)) ? fmtNum(self.mppExternal) : null;

  // Two real figures that usually coincide, and reading the same number twice
  // under two labels looks like a bug rather than a fact. scannedSellers counts
  // origins in the scan; walletsQueried counts the payTo addresses those origins
  // resolve to. They diverge only when a seller advertises no wallet, or several
  // sellers settle to one - and THAT is the interesting case, so it is the one
  // that gets two rows. When they agree, say so once and say why.
  //
  // Neither is the number of RANKED rows: the board aggregates by payTo and
  // folds wallets belonging to one seller into one row, and drops sellers with
  // nothing settled, so the ranked population is the board itself (host left
  // out, as in the table). That is the denominator of "top N of M".
  const walletsQueried = Number(snapshot?.walletsQueried);
  const sameCount = Number.isFinite(walletsQueried) && walletsQueried === Number(scannedSellers);
  const boardRows = rankedBoardSize(snapshot, walletAddress);

  const meta = [
    ["rows ranked, one per seller", fmtNum(boardRows)],
    [sameCount ? "sellers scanned, one wallet each" : "sellers scanned", fmtNum(scannedSellers)],
    ...(sameCount ? [] : [["wallets queried", fmtNum(walletsQueried)]]),
    ["bazaar listings", fmtNum(snapshot?.bazaarTotal)],
    ["blocks scanned", fmtNum(snapshot?.scannedBlocks)],
    ["window", windowLabel],
    ["unmatched-transfer ceiling", fmtUsd(snapshot?.maxCallUsd ?? LEADERBOARD_DEFAULTS.maxCallUsd)],
  ];

  const steps = [
    "Discover sellers from the x402 Bazaar discovery listing plus our own crawl, refreshed " + leaderboardCadence() + ".",
    "Read each seller's advertised payTo addresses out of its x402 manifest.",
    "Pull settlement transfers to those addresses from Base event logs with eth_getLogs.",
    `Count a transfer when it matches a price that seller publishes, up to a price-match ceiling (${fmtUsd(snapshot?.priceMatchMaxUsd ?? LEADERBOARD_DEFAULTS.priceMatchMaxUsd)}). Anything matching none of their prices is held to a per-call ceiling (${fmtUsd(snapshot?.maxCallUsd ?? LEADERBOARD_DEFAULTS.maxCallUsd)}), so treasury movements, gift cards and stablecoin conversions are not counted as tool calls.`,
    "Aggregate by payTo, group wallets belonging to one seller, and rank.",
  ];

  const faqs = [
    {
      q: "How is the x402 leaderboard calculated?",
      a: "Sellers are discovered from the x402 Bazaar discovery listing plus Agent402's own crawl, their payTo addresses are read from their x402 manifests, and settlement transfers to those addresses are aggregated from Base event logs via eth_getLogs. A transfer counts when it matches a price that seller advertises, up to a price-match ceiling; a transfer matching none of their published prices is held to a lower per-call ceiling, so treasury movements, gift cards and stablecoin conversions do not inflate a seller. The snapshot refreshes " + leaderboardCadence() + " and the raw JSON is free at /api/leaderboard.",
    },
    {
      q: "Why is Agent402 excluded from its own leaderboard?",
      a: "The table above excludes our own wallet, the same filter /api/leaderboard applies with include=external: an index that ranks itself first is not evidence of anything. Our own figures are published separately in the panel below the table, read from our sales ledger and counting outside buyers only.",
    },
    {
      q: "Can the leaderboard be gamed by self-dealing?",
      a: "Volume alone, yes: paying yourself inflates totalUsd for free. So each row also carries unique buyers and an organic ratio of buyers to calls, and thousands of calls from two wallets read very differently from hundreds of calls from hundreds of wallets.",
    },
  ];

  // --- Ranked table rows -----------------------------------------------------

  const tableRows = rows
    .map((r) => {
      const nameHtml = esc(r.name);
      return `<div class="lb-row${r.rank === "01" ? " first" : ""}"><span class="lb-rank">${esc(r.rank)}</span><span>${nameHtml} <span class="lb-addr">· ${esc(shortAddr(r.wallet))}</span></span><span class="lb-usd">${esc(r.usd)}</span><span class="lb-num">${esc(r.calls)}</span><span class="lb-buyers">${esc(r.buyers)}</span><span class="lb-avg">${esc(r.avg)}</span><span class="lb-organic" style="color:${r.organicBright ? "var(--on-panel)" : "var(--on-panel-faint)"};">${esc(r.organic)}</span></div>`;
    })
    .join("\n      ");

  const warmingHtml = `<div style="padding:var(--sp-7) var(--sp-4h);text-align:center;color:var(--on-panel-faint);font-family:var(--font-mono);font-size:var(--fs-sm);">Warming up: first snapshot in progress. Refresh in a few seconds.</div>`;

  const metaRowsHtml = meta
    .map(([label, value]) => `<tr style="border-bottom:1px solid var(--panel-rule);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-2) var(--sp-4h);color:var(--on-panel-faint);">${esc(label)}</th><td style="padding:var(--sp-2) var(--sp-4h);text-align:right;color:var(--on-panel);">${esc(value)}</td></tr>`)
    .join("");

  const stepsHtml = steps
    .map((s, i) => `<div style="display:grid;grid-template-columns:26px 1fr;gap:var(--sp-3);padding:var(--sp-3) 0;border-bottom:1px solid var(--hairline);"><span style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);">${String(i + 1).padStart(2, "0")}</span><span style="font-size:var(--fs-md);line-height:1.55;color:var(--muted);">${esc(s)}</span></div>`)
    .join("");

  const faqHtml = faqs
    .map((f) => `<article style="padding:var(--sp-5) 0;border-bottom:1px solid var(--hairline);"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0 0 var(--sp-2);color:var(--ink);">${esc(f.q)}</h3><p style="font-size:var(--fs-base);line-height:1.65;color:var(--muted);margin:0;">${proseHtml(f.a, esc)}</p></article>`)
    .join("");

  // --- Page body ---------------------------------------------------------------

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Leaderboard", "/leaderboard"]]);
  const body = `
  <header style="border-bottom:1px solid var(--hairline);">
    <div style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-7);">
      ${crumbs.nav}
      <div class="lb-2col" style="display:grid;grid-template-columns:1.15fr .85fr;gap:var(--sp-8);align-items:start;">
        <div>
          <h1 class="ml-h1-display lb-h1">The <span style="color:var(--accent);">x402</span> seller leaderboard</h1>
          <p style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-4h);">The x402 sellers we can crawl, ranked by <strong style="color:var(--ink);font-weight:700;">real Base USDC settled on chain</strong>, read from event logs, refreshed ${leaderboardCadence()} and free to query.</p>
          <p style="font-size:var(--fs-base);line-height:1.6;color:var(--faint);margin:0 0 var(--sp-5);">Agent402 is excluded from this ranking by default; our own figures are published separately below.</p>
          ${partialNote ? `<p style="font-size:var(--fs-sm);font-family:var(--font-mono);color:var(--accent);max-width:var(--measure);margin:0 0 var(--sp-4h);">${esc(partialNote)}</p>` : ""}
          <div style="display:flex;flex-wrap:wrap;gap:var(--sp-3);">
            <a class="btn btn-secondary ml-cta" href="/api/leaderboard?include=external">GET /api/leaderboard</a>
            <a class="btn btn-secondary ml-cta" href="/marketplace">Browse every seller</a>
          </div>
        </div>
        <div style="border:1px solid var(--hairline);background:var(--panel);border-radius:var(--radius);">
          <div style="display:flex;align-items:center;justify-content:space-between;padding:var(--sp-3) var(--sp-4h);border-bottom:1px solid var(--panel-rule-2);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.08em;color:var(--on-panel-dim);">
            <span>SNAPSHOT</span>
            <span style="display:inline-flex;align-items:center;gap:var(--sp-1);color:var(--accent-lit);"><span style="width:6px;height:6px;border-radius:50%;background:var(--accent-lit);display:inline-block;animation:ml-pulse var(--dur-pulse) ease-in-out infinite;"></span>${cadenceBadge(LEADERBOARD_REFRESH_MS)}</span>
          </div>
          <table class="ml-kv" style="font-family:var(--font-mono);font-size:var(--fs-sm);"><tbody>${metaRowsHtml}</tbody></table>
        </div>
      </div>
    </div>
  </header>
${standingBand(standing || {})}

  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <h2 class="lb-h2" style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0;color:var(--ink);">Ranked by USDC settled.</h2>
    <div class="ml-meta" style="margin:var(--sp-2) 0 var(--sp-4);"><span>${esc(windowLabel)} window</span><span>top ${rows.length} of ${fmtNum(boardRows)} ranked rows</span><span>include=external</span></div>
    <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-5);">Volume alone can be manufactured by paying yourself, so every row also carries distinct paying wallets and an organic ratio of buyers to calls.</p>
    ${hasData ? leaderboardChartHtml(snapshot, walletAddress) : ""}
    <div class="lb-scroll" style="border:1px solid var(--hairline);background:var(--panel);overflow-x:auto;border-radius:var(--radius);">
      <div class="lb-head" style="display:grid;grid-template-columns:36px 1fr 100px 80px 64px 78px 64px;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4h);min-width:820px;font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--on-panel-faint);border-bottom:1.5px solid var(--panel-rule-2);white-space:nowrap;"><span>#</span><span>seller · payTo</span><span style="text-align:right;">usdc settled</span><span style="text-align:right;">calls</span><span style="text-align:right;">buyers</span><span style="text-align:right;">avg ticket</span><span style="text-align:right;">organic</span></div>
      <div style="min-width:820px;">${hasData ? tableRows : warmingHtml}</div>
    </div>
    <div style="display:flex;gap:var(--sp-4h);flex-wrap:wrap;margin-top:var(--sp-3h);font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);">
      <span style="font-family:var(--font-body);font-size:var(--fs-sm);line-height:1.55;">Organic = distinct buyers per 100 calls. Higher means demand is spread across more wallets.</span>
      <a href="/api/leaderboard?include=external" class="ml-tap" style="color:var(--accent);text-decoration:none;">raw JSON →</a>
    </div>
    ${hostRowHtml(host, { dark: false })}
  </section>
${solanaSectionHtml(solana)}
${rankedChainSectionHtml(celo)}

  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <div class="lb-2col ml-pair ml-grid ml-grid-2">
      <div style="padding:var(--sp-6);background:var(--card);">
        <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-3h);">OUR OWN ROW, DISCLOSED</div>
        <h2 style="font-weight:700;font-size:var(--fs-xl);margin:0 0 var(--sp-3h);color:var(--ink);">Agent402, for comparison</h2>
        <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4h);">We run the index, so we keep ourselves out of the ranking above. Here are our own figures instead, from our sales ledger: settlements and rails count paid settlements from outside buyers only, and the proof-of-work row is a lifetime count of free calls, excluding our own monitoring probes.</p>
        <table class="ml-kv" style="font-family:var(--font-mono);font-size:var(--fs-sm);border:1px solid var(--hairline);"><tbody>
          <tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-3h);color:var(--faint);">proof-of-work free calls, lifetime</th><td style="padding:var(--sp-3) var(--sp-3h);text-align:right;color:var(--ink);">${esc(selfPow)}</td></tr>
          ${selfRails ? `<tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-3h);color:var(--faint);">rails with an outside settlement</th><td style="padding:var(--sp-3) var(--sp-3h);text-align:right;color:var(--ink);" data-self-rails>${esc(selfRails)}</td></tr>` : ""}
          ${host ? `<tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-3h);color:var(--faint);">outside settlements, 30 days</th><td style="padding:var(--sp-3) var(--sp-3h);text-align:right;color:var(--accent);" data-host-ext-30d>${esc(fmtNum(host.external30d.settlements))}</td></tr>
          <tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-3h);color:var(--faint);">distinct outside buyers, 30 days</th><td style="padding:var(--sp-3) var(--sp-3h);text-align:right;color:var(--accent);" data-host-buyers-30d>${esc(fmtNum(host.external30d.buyers))}</td></tr>
          <tr style="border-bottom:1px solid var(--hairline);"><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-3h);color:var(--faint);">outside settlements, ${esc(wideLabel(host))}</th><td style="padding:var(--sp-3) var(--sp-3h);text-align:right;color:var(--accent);" data-host-ext-all>${esc(fmtNum(host.externalAllTime.settlements))}</td></tr>` : ""}
          ${selfMpp != null ? `<tr><th scope="row" style="text-align:left;font-weight:400;padding:var(--sp-3) var(--sp-3h);color:var(--faint);">outside settlements over the MPP wire</th><td style="padding:var(--sp-3) var(--sp-3h);text-align:right;color:var(--accent);" data-self-mpp>${esc(selfMpp)}</td></tr>` : ""}
        </tbody></table>

      </div>
      <div style="padding:var(--sp-6);background:var(--card);">
        <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-3h);">METHOD</div>
        <h2 style="font-weight:700;font-size:var(--fs-xl);margin:0 0 var(--sp-3h);color:var(--ink);">How the number is built</h2>
        <div style="display:flex;flex-direction:column;gap:0;">${stepsHtml}</div>
        <p style="font-size:var(--fs-md);line-height:1.6;color:var(--faint);margin:var(--sp-4) 0 0;">What the Base table cannot see: settlements on other chains (Solana is read separately above, as inbound transfers), payments to addresses a seller never advertised, and which specific tool was bought. Those are limits of on-chain data, not of the crawler.</p>
        <!-- This table names outside businesses, so it states what it is not.
             A concentration figure next to a company invites an inference we
             have not made and cannot prove, and a row folded to the wrong
             operator is simply an error - both need saying here, where the
             numbers are, plus a route to get a row corrected. -->
        <p style="font-size:var(--fs-md);line-height:1.6;color:var(--faint);margin:var(--sp-3) 0 0;">What this is not: an assessment of any business or its operators. Every figure is an on-chain reading as of the snapshot above. A concentrated row is the ordinary shape for a seller with one large integration partner, a seller in its first weeks, or a seller whose buyers run many agents from one wallet, and we are <strong>not asserting that any flagged row is inauthentic</strong>.</p>
        <p style="font-size:var(--fs-md);line-height:1.6;color:var(--faint);margin:var(--sp-3) 0 0;">Corrections: readings go stale, and wallets can fold to the wrong operator. A seller who believes their row misreads them can write to <a href="mailto:help@agent402.tools" style="color:var(--accent);">help@agent402.tools</a> and we will re-scan and correct or withdraw it.</p>
      </div>
    </div>
  </section>

  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
    <h2 class="lb-h2" style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-5);color:var(--ink);">Questions about this table.</h2>
    <div style="display:flex;flex-direction:column;gap:0;border-top:1px solid var(--hairline);max-width:var(--measure);">${faqHtml}</div>
  </section>

  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
    <div class="ml-cta-panel" style="background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-7) var(--sp-7);position:relative;overflow:hidden;border-radius:var(--radius);">
      <div style="position:relative;">
        <h2 class="lb-h2" style="font-weight:700;font-size:var(--fs-3xl);line-height:1.02;letter-spacing:-.025em;margin:0 0 var(--sp-3h);color:var(--on-panel);">Want a row here?</h2>
        <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--on-panel-muted);margin:0 0 var(--sp-5);max-width:var(--measure);">Serve x402 challenges, register your origin, and the crawler picks you up on the next pass. Listing is free and nothing is deducted from your price.</p>
        <div style="display:flex;gap:var(--sp-3);flex-wrap:wrap;">
          <a class="btn btn-primary on-panel ml-cta" href="/sell">List your API free →</a>
          <a class="btn btn-secondary on-panel ml-cta" href="/what-is-x402">x402 and MPP on Agent402</a>
        </div>${sellerAdMention({ style: "font-size:var(--fs-sm);line-height:1.6;color:var(--on-panel-muted);margin:var(--sp-4) 0 0;max-width:var(--measure);", linkStyle: "color:var(--on-panel);" })}
      </div>
    </div>
  </section>

  ${ledgerFooterCompact()}`;

  const canonical = `${baseUrl}/leaderboard`;
  const title = "x402 seller leaderboard - ranked by real on-chain USDC settled";
  const description =
    "The public on-chain ranking of x402 sellers by Base USDC settled volume: calls settled, total USD and unique buyers per seller. Snapshot refreshed " + leaderboardCadence() + ", built from the x402 Bazaar discovery listing and eth_getLogs. This page shows the head of the board; the free JSON carries the rest. Agent402 excluded from its own ranking.";

  const orgLd = siteOrgLd(baseUrl);
  const datasetLd = { "@type": "Dataset", "@id": `${canonical}#dataset`, name: "x402 seller leaderboard - Base USDC settled volume", description: "On-chain snapshot, refreshed " + leaderboardCadence() + ", ranking every indexed x402 seller by Base USDC settled volume: calls settled, total USD and unique buyers per seller. Pipeline: x402 Bazaar discovery, eth_getLogs over recent blocks, a per-call USD ceiling to exclude non-payment transfers, then aggregation by payTo address. Agent402 is excluded from the default view.", creator: { "@id": `${baseUrl}/#organization` }, license: "https://www.gnu.org/licenses/agpl-3.0.html", isAccessibleForFree: true, temporalCoverage: "P7D", measurementTechnique: "On-chain event log aggregation by recipient address", variableMeasured: [
    { "@type": "PropertyValue", name: "totalUsd", description: "USDC settled to the seller's payTo addresses in the window" },
    { "@type": "PropertyValue", name: "callsSettled", description: "Count of settlement transfers observed" },
    { "@type": "PropertyValue", name: "uniqueBuyers", description: "Distinct paying wallets" },
  ], distribution: { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${baseUrl}/api/leaderboard` } };
  const faqLd = { "@type": "FAQPage", "@id": `${canonical}#faq`, mainEntity: faqs.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };

  const extraCss = `
.lb-row{display:grid;grid-template-columns:36px 1fr 100px 80px 64px 78px 64px;gap:var(--sp-3);padding:var(--sp-3) var(--sp-4h);color:var(--on-panel);border-bottom:1px solid var(--panel-rule);min-width:820px}
.lb-row:last-child{border-bottom:none}
.lb-row.first{background:linear-gradient(90deg,color-mix(in srgb, var(--accent) 13%, transparent),transparent)}
.lb-rank{color:var(--on-panel-faint);font-weight:700}
.lb-row.first .lb-rank{color:var(--accent-lit)}
.lb-name{color:var(--on-panel);text-decoration:none;border-bottom:1px solid transparent}
.lb-addr{color:var(--on-panel-faint)}
.lb-usd{text-align:right;color:var(--accent-lit);font-weight:700;font-variant-numeric:tabular-nums}
.lb-num{text-align:right;font-variant-numeric:tabular-nums}
.lb-buyers{text-align:right;color:var(--on-panel-muted);font-variant-numeric:tabular-nums}
.lb-avg{text-align:right;color:var(--on-panel-faint);font-variant-numeric:tabular-nums}
.lb-organic{text-align:right;font-variant-numeric:tabular-nums}
@media (max-width: 900px) {
  .lb-2col { grid-template-columns: minmax(0,1fr) !important; }
}
@media (max-width: 600px) {
  .lb-2col > div { padding: var(--sp-5) var(--sp-4) !important; }
  .lb-h1 { font-family: var(--font-body) !important; font-weight: 800 !important; letter-spacing: -.02em !important; font-size: var(--fs-3xl) !important; }
  .lb-h2 { font-size: var(--fs-2xl) !important; }
}`;

  return ledgerShell({
    title,
    description,
    canonical,
    baseUrl,
    activePath: "/leaderboard",
    jsonLd: [orgLd, crumbs.ld, datasetLd, faqLd],
    extraCss: extraCss + CHART_CSS,
    body,
  });
}
