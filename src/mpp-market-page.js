// The MPP marketplace (/mpp-marketplace) - a live, independently-verified
// directory of sellers on the MPP payment protocol, parallel to the x402
// marketplace (src/market-page.js) but a different seller population and a
// much simpler data model: no on-chain settlement join (MPP sellers aren't
// necessarily on our own leaderboard - we don't have call/volume data for
// them), just what the mpp.dev registry advertises plus our own live
// verification of it (src/mpp-index.js).
import { ledgerShell, ledgerFooterCompact, esc, safeHref, breadcrumbNavFromLd, breadcrumbLd, HOME_CRUMB } from "./ledger-chrome.js";
import { mppChallengeRails } from "./mpp-shim.js";
import { tempoEnabled } from "./mpp-tempo.js";
import { mppCrawlIntervalLabel } from "./mpp-index.js";
import { cadenceWords, BOARD_REFRESH_MS } from "./refresh-cadence.js";
import { hostRowHtml } from "./host-entry.js";

// Crawled seller data is third-party input: only http(s) may become an href
// (safeHref, from ledger-chrome.js, the rule market-page.js uses too).

const CSS = `
.mpr-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:14px;align-items:start;padding:14px 16px;border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);}
.mpr-name{font-weight:700;font-size:var(--fs-base);color:var(--ink);text-decoration:none}
.mpr-host{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin-top:2px}
.mpr-desc{font-size:var(--fs-md);line-height:1.5;color:var(--muted);margin:8px 0}
.mpr-tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.mpr-tag{font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);border:1px solid var(--hairline);padding:2px 6px}
.mpr-endpoint{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--on-panel-soft);background:var(--panel);padding:6px 9px;margin-top:8px;display:inline-flex;flex-wrap:wrap;column-gap:.9em;max-width:100%}
.mpr-endpoint>span{white-space:nowrap;min-width:0}
.mpr-ep-path{overflow:hidden;text-overflow:ellipsis;max-width:100%}
.mpr-verified{display:inline-flex;align-items:center;gap:6px;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--ok);white-space:nowrap}
.mpr-dot{width:7px;height:7px;border-radius:50%;background:var(--ok);display:inline-block}
.mkt-search-wrap{border:1px solid var(--control)}
.mkt-search-wrap:focus-within{border-color:var(--accent)}
.mpr-proven{display:inline-flex;align-items:center;gap:6px;font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--ink);border:1px solid var(--ink);padding:2px 7px;margin-left:8px;white-space:nowrap}
.mlb-scroll{overflow-x:auto}
.mlb-facts{font-size:var(--fs-sm);color:var(--muted);margin:0 0 var(--sp-3);padding-left:var(--sp-4h);line-height:1.55}
.mlb-scroll table{border-collapse:collapse;width:100%;min-width:860px;font-size:var(--fs-md)}
.mlb-scroll th{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);font-weight:700;text-align:left;padding:10px 12px;border-bottom:1px solid var(--hairline)}
.mlb-scroll td{padding:10px 12px;border-bottom:1px solid var(--hairline);vertical-align:top}
.mlb-scroll td.num{font-family:var(--font-mono);text-align:right;white-space:nowrap}
.mlb-scroll th.num{text-align:right}
.mlb-addr{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);text-decoration:none}
/* The names line is its own paragraph (the address sits under it), so widow control binds its tail; each small label stays whole. */
.mlb-who{margin:0}
.mlb-tag{font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);white-space:nowrap}
@media (max-width: 900px){.mpr-row{grid-template-columns:minmax(0,1fr)}}
`;

function agoLabel(ms) {
  if (!ms) return "never";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return `${s | 0}s ago`;
  if (s < 3600) return `${(s / 60) | 0}m ago`;
  if (s < 86400) return `${(s / 3600) | 0}h ago`;
  return `${(s / 86400) | 0}d ago`;
}

const shortAddr = (a) => (a ? `${String(a).slice(0, 6)}…${String(a).slice(-4)}` : "");
const fmtUsd = (n) => (Number(n) >= 100 ? `$${Math.round(Number(n)).toLocaleString("en-US")}` : `$${Number(n || 0).toFixed(2)}`);

/** Leaderboard section: verified MPP sellers ranked by inbound USDC.e transfers
 *  on Tempo to the recipient their LIVE challenge names (src/mpp-leaderboard.js).
 *  A window, not lifetime, and a proxy (any inbound transfer), both said in the
 *  copy. Rows with zero transfers are counted, never listed. */
/** The rows the ranked table shows, host left out, ranks renumbered over
 *  them. The roster's "routable · #N" badges read the same ranks. */
function rankedMppRows(lb) {
  return (Array.isArray(lb?.rows) ? lb.rows : [])
    .filter((r) => !r.self && (r.transfers > 0 || (r.d30?.transfers || 0) > 0))
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

function leaderboardHtml(lb, host = null) {
  // The host's own recipient is NOT ranked: the host card below says the
  // ranked rows never include the host, and its pinned row discloses ours.
  // Ranks are renumbered over what is shown, so no gap reveals where we sat.
  const rows = (Array.isArray(lb?.rows) ? lb.rows : []).filter((r) => !r.self);
  const active = rankedMppRows(lb);
  const floor = lb?.provenFloor;
  const minPayers = lb?.provenMinPayers;
  // The router's own rule, stated as it is applied (tempo-buyer.js): the
  // transfer floor AND distinct payers that are not the recipient itself, then
  // a tempo/charge offer on the live challenge (the router pays charge only).
  const ruleText = `at least ${floor ?? "-"} inbound transfers in the window${minPayers != null ? ` from at least ${minPayers} distinct payers other than the recipient` : ""}, plus a tempo/charge offer on the live challenge`;
  const routerCell = (r) => {
    if (r.routable) return `<span class="mpr-proven">routable</span>`;
    const dim = (t, title = "") => `<span style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);white-space:nowrap;"${title ? ` title="${esc(title)}"` : ""}>${t}</span>`;
    if (r.proven) return dim("session only", "On-chain floor met, but the live challenge offers no tempo/charge - the router pays charge only");
    if (floor != null && r.transfers < floor) return dim(`below floor (${r.transfers.toLocaleString("en-US")} of ${floor} transfers)`);
    if (minPayers != null && r.evidencePayers != null && r.evidencePayers < minPayers) return dim(`too few payers (${r.evidencePayers} of ${minPayers})`);
    return dim("not proven");
  };
  const hours = lb?.window?.approxHours;
  const hist = lb?.history;
  const histNote = hist?.since ? `The 7d and 30d columns sum what we observed since ${esc(hist.since)} (${hist.daysCovered || Object.keys(hist.days || {}).length} UTC day${(hist.daysCovered || 1) === 1 ? "" : "s"}${hist.gaps ? `, ${hist.gaps} refresh gap${hist.gaps === 1 ? "" : "s"} lost blocks` : ""}): a running total from that date, not lifetime.` : "";
  const viaFeed = lb?.window?.source === "tempo-api";
  const windowLabel = viaFeed ? `last ${hours}h` : (hours ? `last ~${hours}h` : "recent window");
  const windowSource = viaFeed
    ? "read from Tempo's transfer index (a 24-hour time window)"
    : `read from the chain by us over the ${esc(windowLabel)} (${lb?.window?.blocks ? `${lb.window.blocks.toLocaleString("en-US")} blocks` : "rpc window"})`;
  // Freshness is a meta line under the heading, never inside it.
  const staleNote = lb?.stale
    ? `<span>stale</span><span>last good read ${lb.generatedAt ? esc(agoLabel(lb.generatedAt)) : "never"}</span>${lb.lastError ? `<span>${esc(lb.lastError)}</span>` : ""}`
    : (lb?.generatedAt ? `<span>read on chain ${esc(agoLabel(lb.generatedAt))}</span>` : "");
  const explorer = "https://explore.tempo.xyz/address/";
  const MAX_NAMES = 4;
  const trs = active.map((r) => {
    const all = r.sellers || [];
    // A seller on a recipient is shown by the name it wrote (escaped, from its
    // envelope) and linked nowhere: the origin tied to a recipient is one whose
    // own challenge names it, which any seller can write for another's.
    const nameOf = (x) => x?.sellerProvided?.name || x?.name || "unnamed service";
    const links = all.slice(0, MAX_NAMES).map((x) => `<span style="color:var(--ink);font-weight:700;white-space:nowrap;">${esc(nameOf(x))}</span>`);
    const more = all.length > MAX_NAMES ? ` <span class="mlb-tag" title="${esc(all.slice(MAX_NAMES).map(nameOf).join(", "))}">+${all.length - MAX_NAMES} more on this recipient</span>` : "";
    // The "+N more" tag stays on the line of the last name, so a narrow
    // screen never leaves it alone on the last line.
    if (more) links.push(`<span style="white-space:nowrap;">${links.pop()}${more}</span>`);
    const shown = links.join(", ");
    // One recipient credited under several names is a shared payment address
    // (a gateway that collects for many services), so it says so instead of
    // reading as if each named company is a seller on this row.
    const sharedTag = all.length > 1 ? `<span class="mlb-tag">shared recipient &middot; ${all.length} services:</span> ` : "";
    const names = sharedTag + shown;
    const who = r.self ? `<span style="font-weight:700;">Agent402</span> <span class="mlb-tag">(this server)</span>${names ? `, ${names}` : ""}` : (names || `<span style="color:var(--faint);">unnamed recipient</span>`);
    return `<tr>
      <td class="num">${r.rank}</td>
      <td><p class="mlb-who">${who}</p><div><a class="mlb-addr" href="${explorer}${esc(r.recipient)}" rel="noopener">${esc(shortAddr(r.recipient))}</a></div></td>
      <td class="num">${r.transfers.toLocaleString("en-US")}</td>
      <td class="num">${(r.d7?.transfers ?? 0).toLocaleString("en-US")}</td>
      <td class="num">${(r.d30?.transfers ?? 0).toLocaleString("en-US")}</td>
      <td class="num">${r.payers.toLocaleString("en-US")}</td>
      <td class="num">${esc(fmtUsd(r.d7?.volumeUsdc ?? r.volumeUsdc))}</td>
      <td>${routerCell(r)}</td>
    </tr>`;
  }).join("");
  const table = active.length
    ? `<div class="mlb-scroll"><table>
      <thead><tr><th class="num">#</th><th>Seller &middot; Tempo recipient</th><th class="num" title="inbound USDC.e transfers in the read window">${esc(windowLabel)}</th><th class="num" title="rolling 7 days of observed transfers">7d</th><th class="num" title="rolling 30 days of observed transfers">30d</th><th class="num" title="distinct payer addresses in the read window">Payers</th><th class="num" title="7-day observed volume">Volume 7d</th><th>Router</th></tr></thead>
      <tbody>${trs}</tbody></table></div>`
    : `<p style="color:var(--muted);font-size:var(--fs-md);margin:0;">${lb?.generatedAt ? "No verified seller's recipient received a USDC.e transfer on Tempo in the window." : `First on-chain read pending. The leaderboard rebuilds ${cadenceWords(BOARD_REFRESH_MS)} from the verified index above.`}</p>`;
  const zero = rows.length - active.length; // host row already left out of both
  // (rows here are lb.rows; a row is active with a window OR a 30d count)
  return `
  <h2 id="leaderboard" style="font-size:var(--fs-xl);font-weight:700;margin:40px 0 6px;border-bottom:1px solid var(--hairline);padding-bottom:8px;">MPP leaderboard &middot; settled on Tempo</h2>
  ${staleNote ? `<p class="ml-meta" style="font-size:var(--fs-xs);margin:0 0 10px;">${staleNote}</p>` : ""}
  <p style="font-size:var(--fs-sm);color:var(--muted);margin:0 0 8px;">Verified sellers ranked by inbound USDC.e transfers on Tempo (chain 4217) to the recipient their <em>live</em> MPP challenge names, ${windowSource}. Ranked by 7d, then window; our own recipient is not ranked and is disclosed below the table.</p>
  <ul class="mlb-facts">
    <li>A window, not lifetime. An inbound transfer is the same proxy the <a href="/guides/smart-order-router" style="color:var(--muted);">router</a> requires before it spends: <span class="mpr-proven" style="margin:0;">routable</span> means ${esc(ruleText)}.</li>${histNote ? `
    <li>${histNote}</li>` : ""}
    <li>Machine-readable: <a href="/api/mpp-leaderboard" style="color:var(--muted);"><code>/api/mpp-leaderboard</code></a>.</li>
  </ul>
  ${table}
  ${hostRowHtml(host)}
  ${zero > 0 ? `<p style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin-top:10px;">${zero.toLocaleString("en-US")} more verified recipient${zero === 1 ? "" : "s"} with no inbound transfer observed (listed below, not ranked).</p>` : ""}`;
}

/** An endpoint label is two whole units: the method and path, then the price.
 *  The price drops to its own line when both do not fit, and a path longer
 *  than the row ends in an ellipsis with the full label in its title. */
function endpointLabelHtml(endpoint) {
  const path = `${String(endpoint.method || "GET").toUpperCase()} ${endpoint.path || ""}`;
  const price = endpoint.payment?.amount
    ? `$${(Number(endpoint.payment.amount) / Math.pow(10, Number(endpoint.payment.decimals ?? 6))).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`
    : "";
  return `<span class="mpr-endpoint" title="${esc(price ? `${path} ${price}` : path)}"><span class="mpr-ep-path">${esc(path)}</span>${price ? `<span class="mpr-ep-price">${esc(price)}</span>` : ""}</span>`;
}

/** A registry description is third-party text, stored cut at a fixed length
 *  (possibly mid-word). A row shows it up to its last whole sentence within
 *  `max` characters, or its last whole word with an ellipsis. */
export function clipProse(text, max = 320) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max + 1);
  const ends = [...head.matchAll(/[.!?](?=\s)/g)].map((m) => m.index + 1);
  const end = ends.length ? ends[ends.length - 1] : 0;
  if (end >= max * 0.5) return t.slice(0, end);
  const cut = head.lastIndexOf(" ");
  return `${t.slice(0, cut > 0 ? cut : max).replace(/[\s,;:.\u2014-]+$/, "")}\u2026`;
}

// A human page shows a seller's own words, escaped, as the listing screen
// left them in the seller-provided envelope; the agent-facing JSON carries
// them only there (src/mpp-index.js screenMppSellerForServe).
function humanView(s) {
  const own = s?.sellerProvided && typeof s.sellerProvided === "object" ? s.sellerProvided : {};
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  return {
    ...s,
    name: typeof own.sellerName === "string" && own.sellerName ? own.sellerName : s.name,
    description: typeof own.description === "string" ? own.description : s.description,
    categories: list(own.categories).length ? list(own.categories) : list(s.categories),
    tags: list(own.tags).length ? list(own.tags) : list(s.tags),
    endpoints: Array.isArray(own.endpoints) && own.endpoints.length ? own.endpoints : s.endpoints,
    docs: own.docs && typeof own.docs === "object" ? own.docs : s.docs,
  };
}

function sellerRowHtml(served, lbByRecipient) {
  const s = humanView(served);
  const endpoint = Array.isArray(s.endpoints) ? s.endpoints[0] : null;
  const rec = (s.offers || []).find((o) => o?.method === "tempo" && o.recipient && lbByRecipient?.has(o.recipient));
  const lbRow = rec ? lbByRecipient.get(rec.recipient) : null;
  const provenHtml = lbRow?.routable ? `<span class="mpr-proven" title="${esc(String(lbRow.transfers))} inbound USDC.e transfers on Tempo in the window">routable${lbRow.rank ? ` &middot; #${lbRow.rank}` : ""}</span>` : "";
  const endpointHtml = endpoint
    ? endpointLabelHtml(endpoint)
    : "";
  // Categories and tags overlap in real registry data (e.g. a service tagged
  // BOTH category "blockchain" and tag "blockchain" - live-verified against
  // one registry service during development) - dedup or the row shows the same
  // word twice.
  const tags = [...new Set([...(s.categories || []), ...(s.tags || [])])].slice(0, 6);
  const tagsHtml = tags.length ? `<div class="mpr-tags ml-strip">${tags.map((t) => `<span class="mpr-tag">${esc(t)}</span>`).join("")}</div>` : "";
  const docsLinks = [
    s.docs?.homepage ? `<a href="${safeHref(s.docs.homepage)}" rel="noopener" style="color:var(--muted);">homepage</a>` : "",
    s.docs?.llmsTxt ? `<a href="${safeHref(s.docs.llmsTxt)}" rel="noopener" style="color:var(--muted);">llms.txt</a>` : "",
    s.docs?.apiReference ? `<a href="${safeHref(s.docs.apiReference)}" rel="noopener" style="color:var(--muted);">openapi.json</a>` : "",
  ].filter(Boolean).join(" &middot; ");
  return `<div class="mpr-row">
    <div>
      <a href="${safeHref(s.docs?.homepage || s.url || s.origin)}" rel="noopener" class="mpr-name"${s.docs?.homepage ? "" : ' title="API origin (no homepage declared)"'}>${esc(s.name)}</a>
      <div class="mpr-host">${esc(String(s.origin || "").replace(/^https?:\/\//, ""))}</div>
      ${s.description ? `<p class="mpr-desc">${esc(clipProse(s.description))}</p>` : ""}
      ${endpointHtml}
      ${tagsHtml}
      ${docsLinks ? `<div style="font-family:var(--font-mono);font-size:var(--fs-2xs);margin-top:8px;">${docsLinks}</div>` : ""}
    </div>
    <span class="mpr-verified"><span class="mpr-dot"></span>verified &middot; probed ${esc(agoLabel(s.lastProbeAt))}${provenHtml}</span>
  </div>`;
}

/** @param baseUrl canonical origin
 *  @param snapshot mppIndexSnapshot() result */
export function mppMarketPage(baseUrl, snapshot, leaderboard = null, { host = null } = {}) {
  const sellers = Array.isArray(snapshot?.sellers) ? snapshot.sellers : [];
  const lbByRecipient = new Map([
    ...(leaderboard?.rows || []).map((r) => [r.recipient, { ...r, rank: null }]),
    ...rankedMppRows(leaderboard).map((r) => [r.recipient, r]),
  ]);
  const verifiedCount = snapshot?.verifiedSellers || 0;
  const discoveredTotal = snapshot?.discoveredTotal || 0;
  const totalEndpoints = sellers.reduce((sum, s) => sum + (Array.isArray(s.endpoints) ? s.endpoints.length : 0), 0);
  // Which chains WE accept MPP payment on — not a seller directory row, this
  // is Agent402's own settlement support. Derived live from mpp-shim.js so it
  // can never drift from the actual gate (empty when the shim isn't mounted).
  const challengeRails = mppChallengeRails();
  const chainsNote = challengeRails.length
    ? (() => {
        const names = challengeRails.map((r) => esc(r.name));
        const namesJoined = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
        const assetsJoined = [...new Set(challengeRails.map((r) => r.asset))].join(" / ");
        return `<p style="font-size:var(--fs-sm);color:var(--faint);margin:10px 0 0;">Agent402 itself accepts MPP payment on ${namesJoined} (${esc(assetsJoined)})${tempoEnabled() ? ", and natively on Tempo, its own MPP payment method" : ""}. <a href="/what-is-mpp" style="color:inherit;white-space:nowrap;">How MPP works here</a>.</p>`;
      })()
    : "";
  // Tempo is a SEPARATE MPP payment method, not an x402-settled chain (it
  // rides Tempo's own TIP-1034 relay, never @x402/express) — deliberately
  // never folded into chainsNote above, which describes x402-derived rails.
  const tempoNote = tempoEnabled() && !challengeRails.length
    ? `<p style="font-size:var(--fs-sm);color:var(--faint);margin:10px 0 0;">Agent402 accepts MPP natively on Tempo, its own MPP payment method.</p>`
    : "";
  const categories = [...new Set(sellers.flatMap((s) => humanView(s).categories || []))];

  const rows = sellers
    .slice()
    .sort((a, b) => (b.verifiedAt || 0) - (a.verifiedAt || 0))
    .map((s) => sellerRowHtml(s, lbByRecipient))
    .join("");

  const honesty = sellers.length === 0
    ? `<p style="color:var(--muted);font-size:var(--fs-md);">No sellers verified yet - the crawler runs ${mppCrawlIntervalLabel()} and this page updates as soon as one clears live verification. Discovery has found ${discoveredTotal.toLocaleString("en-US")} candidate origin${discoveredTotal === 1 ? "" : "s"} so far.</p>`
    : "";

  const gapNote = discoveredTotal > verifiedCount
    ? `<p style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin-top:10px;">${discoveredTotal.toLocaleString("en-US")} candidate origins discovered, ${verifiedCount.toLocaleString("en-US")} independently verified so far - a gap is normal (re-probe pending, or a listing that no longer answers).</p>`
    : "";

  // The roster is the long tail under the leaderboard: folded by default so
  // the page reads leaderboard -> method -> FAQ, open when the board is empty
  // (then the roster is the only evidence on the page).
  const rosterHtml = `
  <details id="sellers" style="margin:40px 0 0;"${(leaderboard?.rows || []).length ? "" : " open"}>
    <summary style="cursor:pointer;font-size:var(--fs-xl);font-weight:800;border-bottom:1px solid var(--hairline);padding-bottom:8px;margin:0 0 14px;list-style:none;">Verified MPP sellers <span class="ml-meta" style="display:inline-flex;margin:0;font-size:var(--fs-xs);font-weight:400;color:var(--muted);"><span>${verifiedCount.toLocaleString("en-US")} rows, folded</span><span>click to open</span></span></summary>
    <p style="font-size:var(--fs-sm);color:var(--faint);margin:-6px 0 12px;">Every row made a real, unpaid request that came back with a genuine WWW-Authenticate: Payment challenge.</p>
    <div style="display:flex;flex-direction:column;gap:8px;">${rows}</div>
    ${honesty}
    ${gapNote}
  </details>`;

  const statsHtml = `
  <div class="ml-2col ml-4col" style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin:26px 0 0;">
    <div style="border:1px solid var(--hairline);background:var(--card);padding:14px 16px;border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">VERIFIED SELLERS</div><div style="font-size:var(--fs-2xl);font-weight:800;">${verifiedCount.toLocaleString("en-US")}</div><p style="font-size:var(--fs-xs);line-height:1.4;color:var(--faint);margin:2px 0 0;">probed live, not just listed</p></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:14px 16px;border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">ENDPOINTS LISTED</div><div style="font-size:var(--fs-2xl);font-weight:800;">${totalEndpoints.toLocaleString("en-US")}</div><p style="font-size:var(--fs-xs);line-height:1.4;color:var(--faint);margin:2px 0 0;">advertised across verified sellers</p></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:14px 16px;border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">CATEGORIES</div><div style="font-size:var(--fs-2xl);font-weight:800;">${categories.length}</div></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:14px 16px;border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">DISCOVERED TOTAL</div><div style="font-size:var(--fs-2xl);font-weight:800;">${discoveredTotal.toLocaleString("en-US")}</div><div class="ml-meta" style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin:2px 0 0;"><span>verified included</span>${discoveredTotal > verifiedCount ? `<span>${(discoveredTotal - verifiedCount).toLocaleString("en-US")} pending or failed</span>` : ""}</div></div>
  </div>`;

  const headerHtml = `
  <div>
    <h1 style="font-size:var(--fs-3xl);font-weight:800;letter-spacing:-.02em;margin:0 0 8px;">The MPP marketplace.</h1>
    <p style="font-size:var(--fs-lg);color:var(--muted);margin:0;">A live-verified index of sellers on the MPP payment protocol. ${verifiedCount.toLocaleString("en-US")} are confirmed by a real, unpaid probe of their own endpoint, not only claimed by a registry.</p>
    ${chainsNote}
    ${tempoNote}
    <div style="margin:18px 0 0;padding:16px 18px;border:1px solid var(--hairline);background:var(--paper);border-radius:var(--radius);">
      <div id="list-api">
        <div style="font-weight:800;font-size:var(--fs-base);margin-bottom:8px;color:var(--ink);">Register in one call</div>
        <label for="reg-origin" style="display:block;font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px;">Your API's origin</label>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <input id="reg-origin" type="url" placeholder="https://api.example.com" style="flex:2 1 220px;font-family:var(--font-mono);font-size:var(--fs-sm);padding:9px 12px;border:1px solid var(--hairline);background:var(--paper);color:var(--ink);">
          <input id="reg-path" type="text" placeholder="/v1/endpoint" aria-label="Priced path to probe (optional)" title="Path (optional)" style="flex:1 1 160px;font-family:var(--font-mono);font-size:var(--fs-sm);padding:9px 12px;border:1px solid var(--hairline);background:var(--paper);color:var(--ink);">
          <button class="btn btn-primary btn-sm" id="reg-go" data-endpoint="/api/mpp-index/register">Submit</button>
        </div>
        <div id="reg-out" role="status" aria-live="polite" data-listed-note="Appears on /mpp-marketplace." style="font-size:var(--fs-sm);color:var(--muted);margin-top:8px;">Free, no account: we list you once your origin answers a real MPP challenge.</div>
      </div>
      <script src="/js/reg-form.js"></script>
    </div>
    ${statsHtml}
  </div>`;

  const methodSection = `
  <div style="padding:26px;border:1px solid var(--hairline);background:var(--card);margin-top:48px;border-radius:var(--radius);">
    <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:14px;">HOW THIS INDEX IS BUILT</div>
    <h2 style="font-weight:700;font-size:var(--fs-xl);margin:0 0 14px;color:var(--ink);">Crawled and verified, not curated</h2>
    <div style="display:flex;flex-direction:column;">${[
      "Discovery: the public mpp.dev services registry, a public MPP explorer's origin list, and anyone who self-registers at POST /api/mpp-index/register.",
      "Every listed origin gets one real, unpaid request. It carries no example input.",
      "A listing counts as verified only when that request genuinely comes back with a WWW-Authenticate: Payment challenge.",
      `A crawl cycle re-probes every known origin ${mppCrawlIntervalLabel()}; a seller that stops answering drops out of the verified count on its own.`,
    ].map((body_, i) => `<div style="display:grid;grid-template-columns:26px 1fr;gap:12px;padding:11px 0;border-bottom:1px solid var(--hairline);"><span style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);">${String(i + 1).padStart(2, "0")}</span><span style="font-size:var(--fs-md);line-height:1.55;color:var(--muted);">${esc(body_)}</span></div>`).join("")}</div>
    <p style="font-size:var(--fs-sm);line-height:1.6;color:var(--faint);margin:14px 0 0;">Two known scope limits: sellers hosted as per-tenant paths on one shared gateway domain aren't discoverable yet, and a seller the mpp.dev registry does not list, whose /openapi.json marks no operation paid, is probed at its origin root unless the submitter names the priced path (the optional path field, or a path property in the POST body).</p>
  </div>`;

  const MPP_FAQS = [
    { q: "What is the MPP marketplace?", a: "A directory of services that accept payments over MPP (the \"Payment\" HTTP authentication scheme), each verified by a real unpaid request that came back with a WWW-Authenticate: Payment challenge." },
    { q: "How is this different from Agent402's x402 marketplace?", a: "Different protocol, different seller population, and a separate crawler. An MPP seller isn't necessarily an x402 seller and vice versa; Agent402 supports both on its own tools and indexes each ecosystem." },
    { q: "How does a seller get listed?", a: "Three ways, all free and automatic: appear in the public mpp.dev registry or on a public MPP explorer's origin list (both crawled), answer an MPP challenge on a 402 our x402 crawler already probes, or register with the form above or POST /api/mpp-index/register. There is no review queue: a listing appears as soon as the probe comes back with WWW-Authenticate: Payment." },
    { q: "How is the MPP leaderboard ranked?", a: "By what the chain shows: for every verified seller we take the recipient address its live MPP challenge names, then count inbound USDC.e transfers to that address on Tempo over the most recent read window (24 hours from Tempo's own transfer index when it is available, otherwise about fifteen hours of blocks read from the RPC, its per-query cap), plus distinct payers and volume." },
    { q: "Why do discovered and verified counts differ?", a: "Discovery finds candidate origins; verification is our own probe of each one. A gap is normal: a fresh discovery awaiting its first probe, or a listing that no longer answers." },
  ];
  const faqHtml = MPP_FAQS.map((f) => `<article class="ml-faq-row"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0;color:var(--ink);">${esc(f.q)}</h3><p style="font-size:var(--fs-base);line-height:1.65;color:var(--muted);margin:0;">${esc(f.a)}</p></article>`).join("");
  const faqSection = `
  <div style="margin:56px 0 0;">
    <h2 style="font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 20px;color:var(--ink);">About this index.</h2>
    <div style="display:flex;flex-direction:column;gap:0;border-top:1px solid var(--hairline);">${faqHtml}</div>
  </div>`;

  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: "The MPP marketplace",
      url: `${baseUrl}/mpp-marketplace`,
      description: `Independently-verified sellers on the MPP payment protocol. ${verifiedCount} verified.`,
      mainEntity: { "@type": "OfferCatalog", name: "MPP-payable agent services", numberOfItems: verifiedCount },
    },
    breadcrumbLd(baseUrl, [HOME_CRUMB, ["MPP marketplace", "/mpp-marketplace"]]),
    {
      "@context": "https://schema.org",
      "@type": "Dataset",
      "@id": `${baseUrl}/mpp-marketplace#dataset`,
      name: "MPP seller index",
      description: "Live-verified directory of MPP payment protocol sellers: origin, description, categories, advertised endpoints, and independent probe verification.",
      license: "https://www.gnu.org/licenses/agpl-3.0.html",
      isAccessibleForFree: true,
      variableMeasured: [
        { "@type": "PropertyValue", name: "verified", description: "Whether a real probe confirmed a genuine WWW-Authenticate: Payment challenge" },
        { "@type": "PropertyValue", name: "categories", description: "Registry-declared service categories" },
        { "@type": "PropertyValue", name: "offers", description: "Payment methods the seller's live challenge offers (method, recipient, currency, chain)" },
        { "@type": "PropertyValue", name: "leaderboard.transfers", description: "Inbound USDC.e transfers on Tempo to the seller's live recipient over the read window" },
      ],
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      "@id": `${baseUrl}/mpp-marketplace#faq`,
      mainEntity: MPP_FAQS.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    },
  ];

  const body = `
<div class="ml-col ml-col-1080">
  <section>${breadcrumbNavFromLd(baseUrl, jsonLd)}${headerHtml}</section>
  <section>${leaderboardHtml(leaderboard, host)}</section>
  <section>${rosterHtml}</section>
  <section>${methodSection}</section>
  <section>${faqSection}</section>
  <section>
    <p class="ml-meta" style="font-size:var(--fs-xs);margin-top:28px;"><span>machine-readable</span><span><a href="/api/mpp-index">/api/mpp-index</a></span><span><a href="/api/mpp-leaderboard">/api/mpp-leaderboard</a></span><span>upstream registry <a href="https://mpp.dev/api/services">mpp.dev/api/services</a></span></p>
  </section>
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title: "MPP marketplace - independently-verified sellers on the MPP protocol",
    description: "A live directory of MPP payment protocol sellers, each independently verified with a real unpaid probe before being listed. Free to browse, free to register.",
    canonical: `${baseUrl}/mpp-marketplace`,
    baseUrl,
    activePath: "/mpp-marketplace",
    jsonLd,
    extraCss: `${CSS}\n@media (max-width: 900px) { .ml-4col { grid-template-columns: repeat(2,1fr) !important; } }`,
    body,
  });
}
