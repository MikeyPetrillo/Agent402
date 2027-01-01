// The seller status page (/marketplace/seller/<host>) and the status-word
// glossary (/sell/status-words).
//
// The status page is a seller's own listing in words: what GET
// /api/index?seller=<host> answers for that host (the record server.js serves
// there, handed in as `record`), each status word with its meaning and what
// the seller can do (src/seller-status-words.js), and how to ask for a
// re-check, move or remove the listing. It shows nothing the public JSON does
// not already expose, except the listing's activity (src/listing-activity.js),
// which it prints only in the answer to its owner's own form: never cached, and
// the public page holds the form alone. No score, sample size or ranking rule. One level is
// stated in words: the proven-seller level, beside a Base verdict of
// settlement_required or settlement_self_funded and in the glossary's
// settlement_required row, from the gate's own two values the server hands in
// as `provenLevel` (provenLevelText, src/seller-status-words.js).
//
// SAFETY. Everything a seller wrote is attacker-controllable. The page shows
// the host (from the index key), each route's method and path, and readings
// this server took; all of it goes through esc(). A seller's name and
// descriptions are not shown. The page is noindex: its URL space is
// seller-chosen text.
import { ledgerShell, ledgerFooterCompact, esc, fmtNum, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { MOVE_PROOF_HTML, MOVE_RESULT_HTML, STATUS_WORD_GROUPS, STATUS_WORDS_PATH, SELLER_STATUS_PATH, LICENSED_MARKET_DATA_NEEDS, SELLER_STATED_LABEL, statusWord, statusWordAnchor, sellerStatusHref, bareSeller, sellerLookupForm, SELLER_LOOKUP_CSS, provenLevelText, PROVEN_LEVEL_WORDS, PROVEN_LEVEL_CHAIN } from "./seller-status-words.js";
import { RECHECK_PATH, WINDOW_DAYS, METRIC_LABELS } from "./seller-reputation.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { OWNER_CHOICE_PATH, OWNER_CHOICE_API } from "./owner-listing-choice.js";
import { priceLabel } from "./index-tools-page.js";
import { reprobeLabel } from "./crawl-cadence.js";
import { freePreviewLinkHtml, FREE_PREVIEW_LINK_TEXT, FREE_PREVIEW_LABEL, FREE_PREVIEW_STATUS_SUB, FREE_PREVIEW_STATUS_NONE, FREE_PREVIEW_STATUS_FAILING, FREE_PREVIEW_ERRORS } from "./seller-free-preview-copy.js";
import { sellerAdMention } from "./seller-ads-copy.js";
import { OWNER_DETAIL_PATH, OWNER_PROOF_PATH, OWNER_PROOF_FIELD } from "./seller-owner-proof.js";
import { FIRST_SALE_FIELD, FIRST_SALE_BOX, FIRST_SALE_FINE } from "./seller-first-sale-copy.js";
import { WEEKLY_NOTE_PATH, NOTE_FORM_TITLE, NOTE_FORM_WHAT, NOTE_FORM_FINE, NOTE_FORM_BUTTON } from "./seller-weekly-note-copy.js";
import { BOARD_PAGE_PATH } from "./request-board-switch.js";
import { BOARD_H1, RECORD_LABEL, RECORD_NOTE } from "./request-board-copy.js";
import { ACTIVITY_TITLE, ACTIVITY_WHAT, ACTIVITY_OWNER_ONLY, ACTIVITY_LIMITS, ACTIVITY_LEFT_OUT, ACTIVITY_REFUSED, activityRows, activityWindowText } from "./listing-activity-copy.js";

export { SELLER_STATUS_PATH, STATUS_WORDS_PATH, sellerStatusHref, bareSeller, sellerLookupForm };

/** A seller's request board record (src/request-board.js recordOf), shown only while REQUEST_BOARD_OFFERS is on: one count, no rating and no text. */
const boardRecordSection = (rec) => `<h2 id="board-record">${esc(BOARD_H1)}</h2>
<table class="ss-kv"><caption class="ml-sr">${esc(BOARD_H1)}</caption><tbody><tr><th scope="row">${esc(RECORD_LABEL)}</th><td>${esc(String(rec.answersBought || "none"))}<span class="ss-sub">${esc(RECORD_NOTE)} <a href="${BOARD_PAGE_PATH}">${esc(BOARD_H1)}</a></span></td></tr></tbody></table>`;

/** Routes shown on the page; the JSON holds the rest. */
export const STATUS_PAGE_ROUTES = 25;
/** How many documentation links the market data block shows. */
const MARKET_DATA_STATED_MAX = 5;

const CSS = `
.ss-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.ss-h1{font-family:var(--font-body);font-weight:800;letter-spacing:-.02em;font-size:var(--fs-3xl);line-height:1.05;margin:0 0 var(--sp-3);color:var(--ink);overflow-wrap:anywhere}
.ss-lead{font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-5);max-width:var(--measure)}
.ss-state{display:inline-block;font-family:var(--font-mono);font-size:var(--fs-sm);font-weight:700;padding:var(--sp-1) var(--sp-3);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);color:var(--ink);margin:0 0 var(--sp-4)}
.ss-state.ok{color:var(--ok)}
.ss-state.bad{color:var(--warn)}
.ss-wrap h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);margin:var(--sp-7) 0 var(--sp-3);padding-bottom:var(--sp-2);border-bottom:1px solid var(--hairline);color:var(--ink)}
.ss-wrap h3{font-family:var(--font-body);font-weight:600;font-size:var(--fs-lg);margin:var(--sp-5) 0 var(--sp-2);color:var(--ink)}
.ss-wrap p,.ss-wrap li{font-size:var(--fs-base);line-height:1.65;color:var(--muted)}
.ss-wrap p{margin:0 0 var(--sp-3);max-width:var(--measure)}
.ss-wrap ol,.ss-wrap ul{margin:0 0 var(--sp-4);padding-left:var(--sp-5);max-width:var(--measure)}
.ss-wrap a{color:var(--accent)}
.ss-wrap code{font-family:var(--font-mono);font-size:var(--fs-sm);overflow-wrap:anywhere}
.ss-kv{width:100%;max-width:760px;border-collapse:collapse;border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius)}
.ss-kv th,.ss-kv td{padding:var(--sp-3) var(--sp-4);border-bottom:1px solid var(--hairline);text-align:left;vertical-align:top;font-size:var(--fs-md);line-height:1.5}
.ss-kv th{font-family:var(--font-mono);font-size:var(--fs-sm);font-weight:400;color:var(--faint);width:34%}
.ss-kv td{color:var(--ink);overflow-wrap:anywhere}
.ss-kv tr:last-child th,.ss-kv tr:last-child td{border-bottom:0}
.ss-kv+p{margin-top:var(--sp-4)}
.ss-sub{display:block;color:var(--muted);font-size:var(--fs-sm);line-height:1.5;margin-top:var(--sp-1)}
.ss-scroll{overflow-x:auto;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card)}
.ss-table{width:100%;min-width:640px;border-collapse:collapse}
.ss-table th,.ss-table td{padding:var(--sp-3) var(--sp-4);border-bottom:1px solid var(--hairline);text-align:left;vertical-align:top;font-size:var(--fs-md);line-height:1.55;color:var(--muted)}
.ss-table thead th{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.08em;text-transform:uppercase;color:var(--faint);font-weight:400}
.ss-table tbody th{font-weight:600;color:var(--ink);overflow-wrap:anywhere}
.ss-table tbody tr:last-child th,.ss-table tbody tr:last-child td{border-bottom:0}
.ss-word{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-transform:none;letter-spacing:0}
.ss-table tbody th{text-transform:none;letter-spacing:0;font-family:var(--font-body);font-size:var(--fs-md)}
${SELLER_LOOKUP_CSS}
/* One column on a phone, three from 600 px: six groups never leave one alone on the last row. */
.ss-toc{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--sp-2);margin:0 0 var(--sp-5);padding:0;list-style:none;max-width:44rem}
@media(min-width:600px){.ss-toc{grid-template-columns:repeat(3,minmax(0,1fr))}}
.ss-toc a{display:block;border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);padding:var(--sp-2) var(--sp-3);font-family:var(--font-mono);font-size:var(--fs-sm);text-decoration:none;color:var(--ink)}
@media(max-width:720px){.ss-wrap{padding:var(--sp-6) var(--sp-4)}.ss-h1{font-size:var(--fs-2xl)}.ss-kv,.ss-kv tbody,.ss-kv tr,.ss-kv th,.ss-kv td{display:block;width:auto}.ss-kv th{border-bottom:0;padding-bottom:0}.ss-kv td{padding-top:var(--sp-1)}.ss-kv tr:last-child th{border-bottom:0}}
`;

const hostOf = (origin) => bareSeller(origin);
const isoMinute = (v) => {
  const ms = typeof v === "number" ? v : Date.parse(String(v || ""));
  return Number.isFinite(ms) && ms > 0 ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : null;
};
/** A route's price as the directory shows it. */
export const listedPrice = priceLabel;

// Two words whose stored sentence explains every case, in the words of a seller
// the router does not buy from now. How the router decides is not described.
const OWN_HISTORY_WORDS = Object.freeze({
  settlement_required: (chain) => [`The router does not buy from you on ${chain} yet: it has not seen enough payments to you from outside buyers.`, "Buyers can pay you directly, and payments from real outside buyers build your history. Check that each paid route answers an unpaid request with its 402."],
  settlement_checked_at_pay_time: (chain) => [`On ${chain} the router decides when a buyer's call reaches you, from the recent payments to your address.`, "Nothing to fix on the listing. Payments from real outside buyers build your history."],
});

/** One glossary row (word, meaning, what to do) with a link to its entry. */
// `own`: [meaning, what to do] for this seller, in place of the glossary's own
// sentences; `bare` leaves the word out, where the seller's outcome is not what it says.
function wordRow(word, group, { label = null, note = "", own = null, bare = false } = {}) {
  const found = statusWord(word, group);
  if (bare && own) return `<tr><th scope="row">${esc(label || word)}</th><td>${esc(own[0])}</td><td>${esc(own[1])}</td></tr>`;
  const w = found && own ? { ...found, means: own[0], do: own[1] } : found;
  if (!w) return `<tr><th scope="row"><span class="ss-word">${esc(label || word)}</span></th><td>${esc(note)}</td><td></td></tr>`;
  return `<tr><th scope="row">${label ? `${esc(label)}<span class="ss-sub">` : ""}<a class="ss-word" href="${esc(statusWordAnchor(w.word, w.group))}">${esc(w.word)}</a>${label ? "</span>" : ""}</th><td>${esc(w.means)}${note ? `<span class="ss-sub">${esc(note)}</span>` : ""}</td><td>${esc(w.do)}</td></tr>`;
}
const wordTable = (rows, caption) => (rows.length ? `<div class="ss-scroll ml-rowlist"><table class="ss-table"><caption class="ml-sr">${esc(caption)}</caption><thead><tr><th scope="col">reading</th><th scope="col">what it means</th><th scope="col">what you can do</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>` : "");

function shell(baseUrl, { path, title, description, body, robots, jsonLd, activePath = "/marketplace" }) {
  return ledgerShell({ title, description, canonical: `${baseUrl}${path}`, baseUrl, activePath, extraCss: CSS, body: `${body}\n${ledgerFooterCompact()}`, ...(robots ? { robots } : {}), ...(jsonLd ? { jsonLd } : {}) });
}

const HOW_TO_LIST = `<ol>
  <li>Answer HTTP 402 with your price, asset, network and payTo on each paid route, to an unpaid request.</li>
  <li>Serve a manifest at <code>/.well-known/x402</code> on the same host (<a href="/sell#manifest">the format</a>).</li>
  <li>Register the origin at <a href="/sell#register">/sell</a>. It is read at once; no account and no review.</li>
  <li>Open this page again. A listed origin shows what was read.</li>
</ol>`;

const moveAndRemove = (baseUrl, host) => `<h2 id="move">Move or remove the listing</h2>
<p><b>Move to a new host.</b> While the old host is still listed and answering, register the new one at <a href="/sell#register">/sell</a> with the old one under Moving hosts, or send the call below with <code>"replaces"</code> naming it. ${MOVE_PROOF_HTML} ${MOVE_RESULT_HTML}</p>
${codeBlock(`curl -X POST ${baseUrl}/api/index/register \\
  -H 'content-type: application/json' \\
  -d '{"origin":"https://YOUR-NEW-HOST","replaces":"https://${host || "YOUR-OLD-HOST"}"}'`, { name: "the move call", wrap: true })}
<p><b>Remove it, without email.</b> Serve a plain text file at <code>${OWNER_CHOICE_PATH}</code> on this origin holding the one word <code>remove</code>, then make the call below. The file shows that you run the host; the call reads it once and the row is withdrawn. The word <code>listed</code> lifts it.</p>
<p><b>Stay listed, not bought by the router.</b> The same file with the word <code>list-only</code>, then the same call: buyers still find and pay you directly.</p>
${codeBlock(`curl -X POST ${baseUrl}${OWNER_CHOICE_API} \\
  -H 'content-type: application/json' \\
  -d '{"origin":"https://${host || "YOUR-API-HOST"}"}'`, { name: "the listing choice call", wrap: true })}
<p><b>Or by email.</b> Write to <a href="mailto:${esc(COMPANY_MAILBOXES.operator)}">${esc(COMPANY_MAILBOXES.operator)}</a> from an address at the listed domain and a person does either. One route leaves by itself when it answers 410, or when your manifest stops listing it.</p>`;

/**
 * The page of a host the index does not hold.
 * @param state { host, indexing?: {state, retryAfterSeconds}, self?: boolean }
 */
export function sellerNotListedPage(baseUrl, { host = "", indexing = null, self = false, unread = null } = {}) {
  const shown = hostOf(host).slice(0, 253);
  const body = `<div class="ss-wrap">
${breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Marketplace", "/marketplace"], ["Listing status", SELLER_STATUS_PATH]]).nav}
<h1 class="ss-h1">${shown ? `Listing status: ${esc(shown)}` : "Check your listing"}</h1>
${indexing
    ? `<p class="ss-state">Still loading</p>
<p class="ss-lead">The seller index is still loading on this server (${esc(indexing.state)}), so this is not an answer about ${esc(shown)}. Try again in ${fmtNum(indexing.retryAfterSeconds)} seconds.</p>`
    : self
      ? `<p class="ss-state">This host</p>
<p class="ss-lead">This is the server you are reading. Its own tools are on <a href="/tools">/tools</a> and its own measurements on <a href="/status">/status</a>.</p>`
      : shown
        ? `<p class="ss-state bad">Not listed yet</p>
<p class="ss-lead">The index holds no seller at <code>${esc(shown)}</code>. Listing is free.</p>${unread ? `
<p id="last-read"><b>The last registration read listed nothing.</b> ${esc(String(unread.errorSummary || unread.lastError || "the read found no x402 documents").slice(0, 300))}${unread.lastReadAt ? ` (read ${esc(String(unread.lastReadAt).slice(0, 16).replace("T", " "))} UTC)` : ""}. No row is kept for this origin; registering again reads it again. You can <a href="/sell#validate">check a document before you publish it</a>.</p>` : ""}`
        : `<p class="ss-lead">Enter the host your paid API is served from to see what the index holds for it.</p>`}
${sellerLookupForm({ value: shown })}
${indexing || self ? "" : `<h2 id="get-listed">Get listed</h2>
${HOW_TO_LIST}
${shown ? `<h2 id="why">If you expected to be listed</h2>
<ul>
  <li><b>Another host.</b> A listing is keyed by the host that serves the paid routes. If your API is on <code>api.</code> or another subdomain, look that host up.</li>
  <li><b>Waiting in line.</b> A registration can answer <a href="${STATUS_WORDS_PATH}#registration-queued"><code>queued</code></a>: the origin is read when a slot frees up, and registering again reports your place.</li>
  <li><b>Not verified.</b> An origin is listed only when a read finds an x402 route on it: a manifest, or a paid route that answers 402. Registering again retries and says what it read.</li>
  <li><b>Testnet only.</b> The index lists mainnet payments. Keep a mainnet accept beside any testnet one.</li>
</ul>` : ""}`}
<p>Every status word is explained in the <a href="${STATUS_WORDS_PATH}">status words</a>.</p>
</div>`;
  return shell(baseUrl, {
    path: shown ? sellerStatusHref(shown) : SELLER_STATUS_PATH,
    title: shown ? `${shown}: not listed yet - Agent402` : "Check your listing status - Agent402",
    description: shown ? `The Agent402 index holds no seller at ${shown}. The steps to get listed, free.` : "Look up what the Agent402 index holds for your x402 API: listing, last read, routes, networks, reputation and router verdict.",
    body,
    robots: "noindex, follow",
  });
}

/** The activity section: the owner's numbers when `view` holds them, else the form that asks for them. */
/** The weekly note's opt-in (src/seller-weekly-note.js), drawn only in the answer to a passed owner proof and only while the note is on: `note` is its signed form fields and the sender, and `note.firstSale` draws the unticked box for the first purchase email. */
function noteForm(note) {
  const hidden = ["seller", "digest", "exp", "sig"].map((k) => `<input type="hidden" name="${k}" value="${esc(note[k])}">`).join("");
  const from = note.from?.name ? ` From ${esc(note.from.name)}${note.from.postal ? `, ${esc(note.from.postal)}` : ""}${note.from.contact ? `, <a href="mailto:${esc(note.from.contact)}">${esc(note.from.contact)}</a>` : ""}.` : "";
  return `
<h3 id="weekly-note">${esc(NOTE_FORM_TITLE)}</h3>
<p>${esc(NOTE_FORM_WHAT)}</p>
<form class="ss-form" method="post" action="${esc(WEEKLY_NOTE_PATH)}">${hidden}
  <label for="ss-note-email">Your email</label>
  <input id="ss-note-email" class="ph-no-capture" type="email" name="email" maxlength="254" autocomplete="email" required>${note.firstSale ? `
  <label class="ss-check"><input type="checkbox" name="${FIRST_SALE_FIELD}" value="1"><span>${esc(FIRST_SALE_BOX)}</span></label>` : ""}
  <button class="btn btn-secondary" type="submit">${esc(NOTE_FORM_BUTTON)}</button>
</form>
<p>${esc(NOTE_FORM_FINE)}${note.firstSale ? ` ${esc(FIRST_SALE_FINE)}` : ""}${from} <a href="/privacy">Privacy</a></p>`;
}

function activitySection(baseUrl, host, { view = null, refused = null, note = null } = {}) {
  if (view) {
    return `<h2 id="activity">${esc(ACTIVITY_TITLE)}</h2>
<p>${esc(activityWindowText(view))} ${esc(ACTIVITY_OWNER_ONLY)}</p>
<table class="ss-kv"><caption class="ml-sr">${esc(ACTIVITY_TITLE)}</caption><tbody>${activityRows(view).map((r) => `<tr><th scope="row">${esc(r.label)}</th><td>${esc(r.value)}${r.note ? `<span class="ss-sub">${esc(r.note)}</span>` : ""}</td></tr>`).join("")}</tbody></table>
<p>${esc(ACTIVITY_LIMITS)}</p>
<p>${esc(ACTIVITY_LEFT_OUT)}</p>${note ? noteForm(note) : ""}`;
  }
  const why = refused ? ACTIVITY_REFUSED[refused] || ACTIVITY_REFUSED.busy : "";
  return `<h2 id="activity">${esc(ACTIVITY_TITLE)}</h2>
<p>${esc(ACTIVITY_WHAT)} ${esc(ACTIVITY_OWNER_ONLY)}</p>
<p>To read them, pick a secret and serve <code>{"${OWNER_PROOF_FIELD}":"&lt;its SHA-256, in hex&gt;"}</code> at <code>${OWNER_PROOF_PATH}</code> on this origin (<a href="/sell#own-reputation">the steps</a>). Then enter the secret here.</p>
${why ? `<p id="activity-error" class="ss-state bad" role="alert">${esc(why)}</p>` : ""}
<form class="ss-form" method="post" action="${esc(sellerStatusHref(host))}#activity">
  <label for="ss-secret">Your secret</label>
  <input id="ss-secret" class="ph-no-capture" type="password" name="secret" minlength="32" maxlength="200" autocomplete="off" required${why ? ` aria-invalid="true" aria-describedby="activity-error"` : ""}>
  <button class="btn btn-secondary" type="submit">Show my numbers</button>
</form>
<p>As JSON: <code>GET ${esc(`${OWNER_DETAIL_PATH}?seller=${encodeURIComponent(host)}`)}</code> with the secret in the <code>X-Agent402-Owner-Proof</code> header, under <code>listingActivity</code>.</p>`;
}

/**
 * The page of a listed seller.
 * @param record  the GET /api/index?seller= answer for it (sellerRecordAsServed)
 * @param opts    { networkName: (caip2) => display name or null, chainName: (key) => display name,
 *                  activity: { view, refused } for the answer to the owner's form, {} for the form alone, null for neither }
 */
export function sellerStatusPage(baseUrl, record, { networkName = () => null, chainName = (k) => k, provenLevel = null, activity = null, freePreview = null, boardRecord = null } = {}) {
  const r = record || {};
  const host = hostOf(r.origin);
  const rep = r.reputation && typeof r.reputation === "object" ? r.reputation : null;
  const replaced = typeof r.succeededBy === "string" && r.succeededBy;
  const tools = Array.isArray(r.tools) ? r.tools : [];
  const toolCount = Number(r.toolCount) || 0;
  const networks = (Array.isArray(r.networks) ? r.networks : []).map((n) => networkName(n) || String(n));
  const netNames = [...new Set(networks)];
  const spend = Array.isArray(r.legend?.routerSpendChains) ? r.legend.routerSpendChains : [];
  const byChain = r.routerDispatchByChain && typeof r.routerDispatchByChain === "object" ? r.routerDispatchByChain : {};
  const routerNow = r.routerDispatchEligible === true;
  // A route the router pays now through the unproven lane makes the seller
  // buyable for that route while its seller-level verdict still reads false.
  const callable = (t) => t?.executeViaCallableNow === true || t?.routerDispatchEligible === true;
  const laneRoutes = replaced ? 0 : tools.filter((t) => t?.executeViaCallableNow === true).length;
  const allRoutes = laneRoutes > 0 && laneRoutes === tools.length && toolCount <= tools.length;
  const routesWords = (n, total) => (n === total ? (n === 1 ? "your route" : `all ${fmtNum(n)} of your routes`) : `${fmtNum(n)} of your ${fmtNum(total)} routes`);
  const pw = r.paywall && typeof r.paywall === "object" ? r.paywall : null;

  // ---- the summary table
  const kv = [];
  const row = (label, value, sub = "") => kv.push(`<tr><th scope="row">${esc(label)}</th><td>${value}${sub ? `<span class="ss-sub">${sub}</span>` : ""}</td></tr>`);
  row("Listed", replaced ? "No: replaced" : "Yes", replaced ? `This origin was replaced by <a href="${esc(sellerStatusHref(r.succeededBy))}">${esc(hostOf(r.succeededBy))}</a>. It is not ranked or listed; it still answers here.` : "Buyers can find this origin in the directory and pay it directly.");
  row("Last read", esc(isoMinute(r.fetchedAt) || "not read yet"), r.lastReadIncomplete?.at ? `Our read at ${esc(isoMinute(r.lastReadIncomplete.at) || "an unknown time")} did not complete; the listing from the last completed read stands.` : `Each site is read ${esc(reprobeLabel())}.`);
  row("Read result", r.routable ? "Readable" : "Not readable", r.routable ? "The last read found your routes." : "The last read found no routes, so nothing is routed to this origin until a read succeeds.");
  row("Routes held", r.toolsCapped === true && Number(r.toolsTotal) > toolCount ? `${fmtNum(toolCount)} of ${fmtNum(r.toolsTotal)}` : fmtNum(toolCount), [
    r.toolsCapped === true ? `Your listing held more than the ${fmtNum(r.toolCap)} routes the index keeps for one seller.` : "",
    Number(r.declaredToolCount) > 0 ? `Your manifest states ${fmtNum(r.declaredToolCount)}.` : "",
    Number.isFinite(Number(r.paidToolCount)) && r.paidToolCount !== undefined ? `${fmtNum(r.paidToolCount)} read as paid.` : "",
  ].filter(Boolean).join(" "));
  row("Networks", netNames.length ? esc(netNames.join(", ")) : "None learned", netNames.length ? "The chains your own 402s advertise." : "No paid route answered our unpaid request with a 402, so no chain was learned.");
  row("Paywall check", !pw ? "Not checked yet" : pw.ok === true ? "Answers 402" : pw.reason ? `<span class="ss-word">${esc(pw.reason)}</span>` : "No verdict", pw?.at ? `Checked ${esc(isoMinute(pw.at) || "")}${Number(pw.status) > 0 ? `, HTTP ${esc(pw.status)}` : ""}.` : "");
  row("Reputation", rep ? `<span class="ss-word">${esc(rep.verdict || "not-enough-data")}</span>` : "Not measured here", rep ? `Over a rolling ${fmtNum(rep.windowDays || WINDOW_DAYS)} days.` : "");
  // The seller's free preview link (src/seller-free-preview.js): a link only,
  // and only while the feature is on (`freePreview` is null otherwise). The
  // address was checked as https on this host before it was kept; it is
  // escaped here and never followed for a reader.
  if (freePreview && !replaced) {
    const fp = freePreview.record && typeof freePreview.record.url === "string" ? freePreview.record : null;
    if (fp && fp.passing === true) row(FREE_PREVIEW_LABEL, freePreviewLinkHtml(fp, esc, FREE_PREVIEW_LINK_TEXT), `${esc(FREE_PREVIEW_STATUS_SUB)} We last looked ${esc(isoMinute(fp.checkedAt) || "")}.`);
    else if (fp) row(FREE_PREVIEW_LABEL, "Not shown", `${esc(FREE_PREVIEW_STATUS_FAILING)}${fp.reason && FREE_PREVIEW_ERRORS[fp.reason] ? ` ${esc(FREE_PREVIEW_ERRORS[fp.reason])}` : ""} <a href="/sell#free-preview">How to name one</a>.`);
    else row(FREE_PREVIEW_LABEL, "None", `${esc(FREE_PREVIEW_STATUS_NONE)} <a href="/sell#free-preview">How to name one</a>.`);
  }
  row("Router", replaced ? "Does not buy here: replaced" : routerNow ? "Buys from this seller" : laneRoutes ? `Can buy ${routesWords(laneRoutes, Math.max(tools.length, toolCount))}` : "Does not buy from this seller now", `${laneRoutes && !routerNow || replaced || !r.routerDispatchReason ? "" : `<span class="ss-word">${esc(r.routerDispatchReason)}</span>. `}${replaced ? "" : "A listed seller is always payable directly by a buyer."}`);

  // ---- last read error
  const errorRows = [];
  if (r.error) errorRows.push(wordRow(r.errorKind || "seller-answer", "listing", { note: `The read said: ${String(r.error).slice(0, 300)}` }));
  if (r.source) errorRows.push(wordRow(r.source, "listing"));
  if (r.toolsCapped === true) errorRows.push(wordRow("toolsCapped", "listing"));
  const fallbackList = Array.isArray(r.fallbackErrors) && r.fallbackErrors.length
    ? `<p>What each document answered on the last read that fell back:</p><ul>${r.fallbackErrors.slice(0, 6).map((f) => `<li><code>${esc(String(f?.path || "").slice(0, 80))}</code>: ${esc(String(f?.error || "").slice(0, 240))}</li>`).join("")}</ul>` : "";

  // ---- paywall
  const paywallRows = pw && pw.ok !== true && pw.reason ? [wordRow(pw.reason, "paywall")] : [];

  // ---- reputation: one line per metric, then each distinct word once
  const repRows = [];
  const metricRows = [];
  if (rep) {
    const words = new Set([rep.verdict || "not-enough-data"]);
    metricRows.push(`<tr><th scope="row">Overall</th><td><span class="ss-word">${esc(rep.verdict || "not-enough-data")}</span></td><td></td></tr>`);
    for (const [key, m] of Object.entries(rep.metrics && typeof rep.metrics === "object" ? rep.metrics : {})) {
      const word = m?.status === "scored" && m.level ? m.level : "not-enough-data";
      words.add(word);
      metricRows.push(`<tr><th scope="row">${esc(METRIC_LABELS?.[key] || key)}</th><td><span class="ss-word">${esc(word)}</span></td><td${Number(m?.lastMeasuredAt) || Date.parse(String(m?.lastMeasuredAt || "")) ? ` data-col="last measured"` : ""}>${esc(isoMinute(m?.lastMeasuredAt) || "not measured yet")}</td></tr>`);
    }
    for (const w of words) repRows.push(wordRow(w, "reputation"));
    if (rep.measurementIssue) repRows.push(wordRow("measurementIssue", "reputation", { note: Array.isArray(rep.measurementIssue.days) ? `Days left out: ${rep.measurementIssue.days.slice(0, 10).join(", ")}.` : "" }));
  }
  const rc = rep?.recheck && typeof rep.recheck === "object" ? rep.recheck : null;
  const recheckRows = rc ? [wordRow(rc.status || "none", "recheck", { note: [rc.requestedAt ? `Requested ${isoMinute(rc.requestedAt)}.` : "", rep.lastRecheckedAt ? `Last re-checked ${isoMinute(rep.lastRecheckedAt)}.` : ""].filter(Boolean).join(" ") }), ...(rc.reason ? [wordRow(rc.reason, "recheck")] : [])] : [];

  // ---- router
  const routerRows = [];
  const chainKeys = Object.keys(byChain);
  if (!chainKeys.length && r.routerDispatchReason) routerRows.push(wordRow(r.routerDispatchReason, "router", { label: "Every chain", own: OWN_HISTORY_WORDS[r.routerDispatchReason]?.("any chain") || null }));
  for (const c of chainKeys) {
    const v = byChain[c] || {};
    // The words whose stored sentence covers every seller say here what holds for this one.
    const onChain = tools.filter((t) => t?.routerDispatchByChain?.[c]?.unprovenTier === true || t?.routerDispatchByChain?.[c]?.eligible === true).length;
    const buys = v.eligible !== true && (v.unprovenTier === true || (onChain > 0 && laneRoutes > 0));
    const detailWord = typeof v.detail === "string" && statusWord(v.detail, "router") ? v.detail : null;
    const own = buys ? [onChain ? `The router can buy ${routesWords(onChain, Math.max(tools.length, toolCount))} on ${chainName(c)}.` : `The router can buy from you on ${chainName(c)}.`, "Payments from real outside buyers build your history."]
      : detailWord ? [`The router does not buy from you on ${chainName(c)} now. The next row says why.`, "See the next row."]
      : OWN_HISTORY_WORDS[v.reason || r.routerDispatchReason]?.(chainName(c)) || null;
    routerRows.push(wordRow(v.reason || r.routerDispatchReason, "router", { label: chainName(c), own, bare: buys, note: !own && !detailWord && typeof v.detail === "string" ? `Detail: ${v.detail.slice(0, 300)}` : "" }));
    if (detailWord) routerRows.push(wordRow(detailWord, "router", { label: `${chainName(c)}, detail` }));
  }
  // The proven-seller level, said once where a Base verdict (or the one
  // verdict of a record with no per-chain map) is one of the two words it
  // explains. The existing rows keep their own sentences, the unproven lane's too.
  const levelApplies = chainKeys.length
    ? PROVEN_LEVEL_WORDS.includes(byChain[PROVEN_LEVEL_CHAIN]?.reason)
    : PROVEN_LEVEL_WORDS.includes(r.routerDispatchReason);
  const levelText = levelApplies ? provenLevelText(provenLevel) : "";

  // ---- market data routes: listed, and bought only after a person here has
  // read the seller's source and terms (src/licensed-market-data.js). A
  // documentation link the seller's own OpenAPI states is shown as text,
  // labeled as the seller's statement: display only, it decides nothing.
  const licensedTools = tools.filter((t) => Object.values(t?.routerDispatchByChain && typeof t.routerDispatchByChain === "object" ? t.routerDispatchByChain : {}).some((v) => v?.detail === "licensed_market_data"));
  const statedDocs = licensedTools.filter((t) => typeof t?.sellerDocsUrl === "string" && t.sellerDocsUrl).slice(0, MARKET_DATA_STATED_MAX);
  const marketData = licensedTools.length ? `<h3 id="market-data">Market data routes</h3>
<p>${fmtNum(licensedTools.length)} of your routes ${licensedTools.length === 1 ? "is" : "are"} named for market data such as stock, option or currency-market prices (<a class="ss-word" href="${esc(statusWordAnchor("licensed_market_data", "router"))}">licensed_market_data</a>). Your listing is unaffected: ${licensedTools.length === 1 ? "the route stays" : "the routes stay"} in the index and buyers pay you directly. ${esc(LICENSED_MARKET_DATA_NEEDS)} Write to <a href="mailto:${esc(COMPANY_MAILBOXES.operator)}">${esc(COMPANY_MAILBOXES.operator)}</a> with both, from an address at the listed domain.</p>
${statedDocs.length ? `<p>Documentation links your own OpenAPI document gives for ${statedDocs.length === 1 ? "this route" : "these routes"}, ${esc(SELLER_STATED_LABEL)}. They do not change the verdict.</p>
<ul>${statedDocs.map((t) => `<li><code>${esc(String(t?.method || "GET"))} ${esc(String(t?.route || "").slice(0, 160))}</code>: <code>${esc(String(t.sellerDocsUrl).slice(0, 200))}</code> <span class="ss-sub">${esc(SELLER_STATED_LABEL)}</span></li>`).join("")}</ul>` : `<p>Your documents state no documentation link for ${licensedTools.length === 1 ? "this route" : "these routes"}. One would be shown here as ${esc(SELLER_STATED_LABEL)}, and would not change the verdict.</p>`}` : "";

  // ---- routes
  const shownTools = tools.slice(0, STATUS_PAGE_ROUTES);
  const routeRows = shownTools.map((t) => `<tr><th scope="row"><code>${esc(String(t?.method || "GET"))} ${esc(String(t?.route || "").slice(0, 160))}</code></th><td>${esc(listedPrice(t))}</td><td>${callable(t) && !replaced ? "directly, or through our router" : "directly"}${t?.routerDispatchReason && !callable(t) ? `<span class="ss-sub"><a class="ss-word" href="${esc(statusWordAnchor(t.routerDispatchReason, "router"))}">${esc(t.routerDispatchReason)}</a></span>` : ""}</td><td>${t?.declared === false ? "not declared" : "declared"}${t?.source ? `, ${esc(String(t.source))}` : ""}</td></tr>`).join("");

  // The optional ad, on the page of an origin that is listed and was read. The
  // line is the same for every seller and links what the terms refuse: this
  // page holds nothing that decides whether an ad would be accepted.
  const adMention = !replaced && r.routable ? sellerAdMention({ rules: true }) : "";

  const jsonHref = `/api/index?seller=${encodeURIComponent(host)}`;
  const repHref = `/api/reputation?seller=${encodeURIComponent(host)}`;
  const body = `<div class="ss-wrap">
${breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Marketplace", "/marketplace"], ["Listing status", SELLER_STATUS_PATH]]).nav}
<h1 class="ss-h1">Listing status: ${esc(host)}</h1>
<p class="ss-state ${replaced || !r.routable ? "bad" : "ok"}">${replaced ? "Replaced" : r.routable ? "Listed" : "Listed, last read failed"}</p>
<p class="ss-lead">What the Agent402 index holds for this origin, from its own reads of public documents and 402s. The same data as JSON: <a href="${esc(jsonHref)}" rel="nofollow"><code>GET ${esc(jsonHref)}</code></a>.</p>
<table class="ss-kv"><tbody>${kv.join("")}</tbody></table>
${boardRecord && !replaced ? boardRecordSection(boardRecord) : ""}
${activity && !replaced ? activitySection(baseUrl, host, activity) : ""}
${errorRows.length || fallbackList ? `<h2 id="read">The last read</h2>
${wordTable(errorRows, "Listing readings for this origin")}
${fallbackList}` : ""}
${paywallRows.length ? `<h2 id="paywall">Paywall check</h2>
${wordTable(paywallRows, "The paywall reading for this origin")}` : ""}
${replaced ? "" : `<h2 id="router">Can the router buy from it</h2>
<p>${routerNow ? "Yes. When a buyer asks the router for an outside seller and one of your routes matches the task, it can buy from you." : laneRoutes ? (allRoutes ? `Yes. When a buyer asks the router for an outside seller and ${tools.length === 1 ? "your route" : "one of your routes"} matches the task, it can buy from you.` : `Yes, for ${routesWords(laneRoutes, Math.max(tools.length, toolCount))}. Buyers can pay you directly for any of them.`) : "Not now. Buyers can still pay you directly."}${spend.length ? ` The router pays on ${esc(spend.map(chainName).join(", "))}, on the chain the buyer paid on.` : ""}</p>
${wordTable(routerRows, "The router verdict per chain")}
${levelText ? `<p id="proven-level">${laneRoutes ? "There is also a proven-seller level on Base, which you have not reached yet. It does not stop the purchases above." : "The router buys on Base from sellers at the proven-seller level."} ${esc(levelText)}</p>` : ""}`}
${marketData}
${rep ? `<h2 id="reputation">Reputation</h2>
<p>Measured by this server over a rolling ${fmtNum(rep.windowDays || WINDOW_DAYS)} days, from its own reads of your origin and from purchases its router made for buyers. A word per metric; the measurements behind each word are in the <a href="/tools/seller-reputation">seller-reputation</a> detail, free for the origin's owner (<a href="/sell#own-reputation">how</a>).</p>
<div class="ss-scroll ml-rowlist"><table class="ss-table"><caption class="ml-sr">Reputation per metric</caption><thead><tr><th scope="col">metric</th><th scope="col">reading</th><th scope="col">last measured</th></tr></thead><tbody>${metricRows.join("")}</tbody></table></div>
<h3>What these readings mean</h3>
${wordTable(repRows, "Reputation readings for this origin")}` : ""}
<h2 id="recheck">Ask for a re-check</h2>
<p>Fixed something? Ask for a fresh measurement. It is free, needs no account, and the result shows on this page.</p>
${codeBlock(`curl -X POST '${baseUrl}${RECHECK_PATH}?seller=${host}'`, { name: "the re-check call", wrap: true })}
${wordTable(recheckRows, "The re-check state for this origin")}
<p>To have your documents re-read and every route re-checked now, register the origin again at <a href="/sell#register">/sell</a>.</p>
${routeRows ? `<h2 id="routes">Routes</h2>
<div class="ss-scroll ml-rowlist"><table class="ss-table"><caption class="ml-sr">Routes the index holds for this origin</caption><thead><tr><th scope="col">route</th><th scope="col">price</th><th scope="col">a buyer pays</th><th scope="col">listing</th></tr></thead><tbody>${routeRows}</tbody></table></div>
<p>${tools.length > shownTools.length || toolCount > shownTools.length ? `The first ${fmtNum(shownTools.length)} of ${fmtNum(toolCount)}. ` : ""}Every route, with its networks and readings, is in <a href="${esc(jsonHref)}" rel="nofollow">the JSON</a>; reputation alone is at <a href="${esc(repHref)}" rel="nofollow"><code>${esc(repHref)}</code></a>.</p>` : ""}
${moveAndRemove(baseUrl, host)}${adMention ? `
<h2 id="advertise">Advertise your service</h2>
${adMention}` : ""}
<h2 id="another">Check another host</h2>
${sellerLookupForm({ id: "ss-host-2" })}
<p>Every status word is explained in the <a href="${STATUS_WORDS_PATH}">status words</a>.</p>
</div>`;
  return shell(baseUrl, {
    path: sellerStatusHref(host),
    title: `${host}: listing status - Agent402`,
    description: `What the Agent402 index holds for ${host}: last read, routes, networks, paywall check, reputation and the router's verdict, each with what the seller can do.`,
    body,
    robots: "noindex, follow",
  });
}

/** /sell/status-words: every word, what it means, what to do. */
export function statusWordsPage(baseUrl, { provenLevel = null } = {}) {
  const levelText = provenLevelText(provenLevel);
  const doCell = (g, w) => `${esc(w.do)}${levelText && g.id === "router" && w.word === "settlement_required" ? ` <span class="ss-sub" id="proven-level">${esc(levelText)}</span>` : ""}`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Sell", "/sell"], ["Status words", STATUS_WORDS_PATH]]);
  const groups = STATUS_WORD_GROUPS.map((g) => `<h2 id="${esc(g.id)}">${esc(g.title)}</h2>
<p>${esc(g.intro)} Where it appears: <code>${esc(g.field)}</code>.</p>
<div class="ss-scroll ml-rowlist"><table class="ss-table"><caption class="ml-sr">${esc(g.title)} words</caption><thead><tr><th scope="col">word</th><th scope="col">what it means</th><th scope="col">what you can do</th></tr></thead><tbody>
${g.words.map((w) => `<tr id="${esc(`${g.id}-${w.word.replace(/[^A-Za-z0-9]+/g, "-")}`)}"><th scope="row"><span class="ss-word">${esc(w.word)}</span></th><td>${esc(w.means)}</td><td>${doCell(g, w)}</td></tr>`).join("\n")}
</tbody></table></div>`).join("\n");
  const body = `<div class="ss-wrap">
${crumbs.nav}
<h1 class="ss-h1">Status words for sellers</h1>
<p class="ss-lead">Every word your listing can carry, what it means and what you can do about it. Your own readings are on your status page.</p>
${sellerLookupForm()}
<ul class="ss-toc">${STATUS_WORD_GROUPS.map((g) => `<li><a href="#${esc(g.id)}">${esc(g.title)}</a></li>`).join("")}</ul>
${groups}
</div>`;
  return shell(baseUrl, {
    path: STATUS_WORDS_PATH,
    title: "Seller status words: what each one means - Agent402",
    description: "Every status word an x402 seller's listing can carry on Agent402, with what each means and what to do. Covers reputation, re-checks, paywall, listing and router words.",
    body,
    activePath: "/sell",
    jsonLd: [crumbs.ld],
  });
}
