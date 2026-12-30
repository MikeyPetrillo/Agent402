// Operator page: the seller ads (/__operator/seller-ads), the view of
// /__operator/seller-ads.json a person reads on a phone: what was paid, what
// waits, runs and is owed, and each paid or free ad with its words and checks.
//
// Every word a seller wrote is escaped and shown as text, never as a link. The
// page is built from named fields only, so nothing private to a seller (its
// key, its checkout) can appear on it. Approve and Decline call the existing
// routes (src/seller-ads-routes.js) from /js/operator-seller-ads.js, after a
// second button that opens on the page. No button sends a refund.
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";
import { SELLER_AD_DECLINE_REASONS, SELLER_AD_REVIEW_LIST, SELLER_AD_PLACE_CHECK, SELLER_AD_NUMBER_TICK, numberTick, adCheckLines, adCountLines, adNoteLines, nextWordsOf } from "./seller-ads-copy.js";
import { adCountryName } from "./ad-countries.js";
import { adWordsNote } from "./seller-ads-rules.js";
import { sellerAdLine } from "./seller-ad-income.js";
import { refundClickUrl } from "./seller-ad-refund-click.js";
import { NOT_CHARGED } from "./not-charged.js";

const money = (n) => (n == null || !Number.isFinite(Number(n)) ? "unknown" : `${Number(n) < 0 ? "-" : ""}$${Math.abs(Number(n)).toFixed(2)}`);
const when = (v) => { const t = Date.parse(v || ""); return Number.isFinite(t) ? `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""; };
const STATUS = Object.freeze({ waiting: "Waits for you to read it", active: "Running", paused: "Paused", ended: "Ended", refused: "Did not run" });
const ORDER = Object.keys(STATUS);
const field = (k, v) => (v === "" || v == null ? "" : `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`);

function checkText(c) {
  if (!c) return "";
  const head = c.ok === true ? "Passed" : c.ok === false ? `Failed${c.failed?.length ? `: ${c.failed.join(", ")}` : ""}` : "Not known";
  return `${head}${c.listed ? ". One of our screens matched this ad" : ""}${c.at ? `, ${when(c.at)}` : ""}${c.priceUsd != null ? `. Price read: $${c.priceUsd} a call` : ""}${c.networks?.length ? ` on ${c.networks.join(", ")}` : ""}`;
}

/** How long is left to decide. */
const leftSaid = (by) => { const h = (Date.parse(by || "") - Date.now()) / 3_600_000; return !Number.isFinite(h) ? "" : h <= 0 ? ", past" : h < 48 ? `, in ${Math.ceil(h)} hours` : `, in ${Math.floor(h / 24)} days`; };
/** What was paid for an ad. A payment that was never kept as a sale is said as such. */
function moneyIn(a) {
  if (a.free) return "$0.00, a free week";
  const by = a.paidWith === "usdc" ? "in USDC" : "by card", other = Object.values(a.sessions || {}).filter((x) => x?.pi !== a.pi).reduce((n, x) => n + (x?.cents || 0), 0);
  return [a.paidCents ? `${money(a.paidCents / 100)} ${by}` : "", other ? `${money(other / 100)} ${by} received and not kept as a sale` : ""].filter(Boolean).join(", ") || "$0.00";
}

/** Why an ad that waits cannot be started or turned away now, from the rules approve and decline hold. */
function actions(a) {
  if (a.status !== "waiting") return "";
  if (a.disputedAt) return `<p class="oa-warn">Its payment is disputed. It waits until the bank decides, and can be neither approved nor declined.</p>`;
  const stop = a.check?.listed === true ? "One of our screens matched this ad, so it cannot be approved. Read its record and the sanctions events first." : a.warnedAt ? "The card network warned that its payment may be fraudulent, so it cannot be approved." : "";
  const reasons = Object.entries(SELLER_AD_DECLINE_REASONS).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join("");
  return `${stop ? `<p class="oa-warn">${esc(stop)}</p>` : `<details class="oa-act"><summary>Approve</summary>
  <p>It starts now and runs 7 days. The seller is told by email.</p>
${tickOf(a)}  <button type="button" data-act="approve" data-id="${esc(a.id)}">Yes, start this ad</button></details>`}
<details class="oa-act"><summary>Decline</summary>
  <p>${a.free ? "It was free, so nothing is owed. Its code stays used. The free week is given back, so you can invite this seller again." : `${esc(money((a.paidCents || 0) / 100))} is then owed back. Nothing is sent now: you approve the refund separately.`} The seller is told the reason.</p>
  <label>Reason<select data-reason><option value="">Choose a reason</option>${reasons}</select></label>
  <label>The words at fault, copied from the ad (needed when the reason is its words)<input type="text" maxlength="160" data-words autocomplete="off"></label>
  <label>A sentence of yours (optional)<input type="text" maxlength="240" data-note autocomplete="off"></label>
  <button type="button" data-act="decline" data-id="${esc(a.id)}">Yes, decline this ad</button></details>`;
}

/** The tick for the business's number, where one waits to be looked up. */
function tickOf(a) {
  const t = numberTick(a);
  return !t ? "" : `  <label class="oa-tick"><input type="checkbox" data-number${t.needed ? " data-needed" : ""}><span>${esc(SELLER_AD_NUMBER_TICK)}</span></label>
  <p>${t.needed ? "This country's ads cannot start without it." : "Without it the ad starts, and its number stays unverified."}</p>
`;
}
/** The notes on an ad's words, or nothing. */
const weigh = (a) => { const l = adNoteLines(a); return l.length ? `<h4>Words to weigh</h4><p>They refuse nothing: you decide.</p><ul class="oa-list oa-warn">${l.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""; };
/** New words a seller sent for an ad that runs: read here, and shown only once approved. */
function newWords(a) {
  const { ad: w, of } = nextWordsOf(a), b = (act, label) => `<button type="button" data-act="${act}" data-id="${esc(a.id)}" data-of="${esc(of)}">${label}</button>`, note = adWordsNote({ name: String(w.name), text: String(w.text) });
  return `<h4>New words to read, sent ${esc(when(a.nextWords.at))}</h4>${weigh(w)}
<p><b>${esc(w.name)}</b>: ${esc(w.text)}</p><p>Page for people: ${esc(w.page || "none")}</p>${note ? `<p class="oa-warn">${esc(note)}</p>` : ""}
<details class="oa-act"><summary>Approve the new words</summary><p>The ad shows them from now. Its time does not change.</p>${b("approve-words", "Yes, show the new words")}</details>
<details class="oa-act"><summary>Decline the new words</summary><p>The ad runs on with the words below.</p>${b("decline-words", "Yes, keep the old words")}</details>
<h4>The words it has now</h4>`;
}

function card(a) {
  const owed = (a.refunds || []).filter((r) => r.state === "approval" || r.state === "pending").reduce((n, r) => n + (r.cents || 0), 0);
  const n = a.counts, note = a.status === "waiting" ? adWordsNote({ name: String(a.name || ""), text: String(a.text || "") }) : null;
  return `<article class="oa-ad" data-ad="${esc(a.id)}">
<h3>${esc(a.name || "Unnamed")} <span class="oa-status">${esc(STATUS[a.status] || a.status)}${a.free ? ", free" : a.paidCents ? `, paid ${esc(money(a.paidCents / 100))} ${a.paidWith === "usdc" ? "in USDC" : "by card"}` : ""}</span></h3>${a.nextWords ? newWords(a) : ""}${a.status === "waiting" ? weigh(a) : ""}
<p class="oa-words">${esc(a.text || "")}</p>${note ? `<p class="oa-warn">${esc(note)}</p>` : ""}
<dl>${field("Address", `${a.method || ""} ${a.url || ""}`.trim())}${field("Page for people", a.page)}${a.check?.priceUsd != null ? field("Price found", `$${a.check.priceUsd} a call`) : ""}${field(a.free ? "Seller" : "Who paid", [a.legalName, a.email, a.billing?.country ? `billed in ${a.billing.country}` : ""].filter(Boolean).join(", "))}${field("Country given", a.country ? `${adCountryName(a.country)} (${a.country})` : "")}${field("Number", a.vatId || a.regNumber ? `${a.vatId || a.regNumber}, ${a.vatVerifiedBy === "person" ? "looked up by a person" : a.vatVerifiedAt ? "confirmed by the EU register" : "not verified"}${a.numberRefusedByProcessor ? ", not taken by the card processor" : ""}` : "")}${field("Checks", checkText(a.check))}${field(a.free ? "Placed" : "Paid", when(a.paidAt || a.free?.at))}${a.status === "waiting" ? field("Decide by", `${when(a.reviewBy)}${leftSaid(a.reviewBy)}`) : ""}${field("Started", when(a.startsAt))}${field("Ends", a.status === "active" ? when(a.endsAt) : "")}${field("Ended", when(a.endedAt))}${field("Reason", [a.reason, a.declined?.why, a.declined?.words ? `"${a.declined.words}"` : "", a.declined?.note].filter(Boolean).join(": "))}${n ? field("Shown", n.shown) + field("Link opened", n.opened) : ""}${field("Money in", moneyIn(a))}${field("Refund owed", owed ? money(owed / 100) : "")}${a.free && a.publishAgreed ? field("Results", a.publishStoppedAt ? `Do not publish: the seller asked us to stop, recorded ${when(a.publishStoppedAt)}` : `May be published, agreed ${when(a.publishAgreed.at)}. Say that the ad was free`) : ""}${field("Order", a.id)}</dl>
${n?.shownOn ? `<details class="oa-act"><summary>Counts by place</summary><ul>${adCountLines(n).map((l) => `<li>${esc(l)}</li>`).join("")}</ul></details>` : ""}${a.status === "waiting" ? `<h4>What our checks found</h4><ul class="oa-list">${adCheckLines(a).map((l) => `<li>${esc(l)}</li>`).join("")}</ul><h4>What to look for</h4><ul class="oa-list">${(a.free ? [`This ad is free, so no card says where the business is. ${SELLER_AD_PLACE_CHECK}`, ...SELLER_AD_REVIEW_LIST] : SELLER_AD_REVIEW_LIST).map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}${actions(a)}${a.free && a.publishAgreed && !a.publishStoppedAt ? `<details class="oa-act"><summary>Stop publishing its results</summary>
  <p>For a seller who asked us by email. Take down what we have published of this ad, and publish nothing more. This can't be undone here.</p>
  <button type="button" data-act="publish-stop" data-id="${esc(a.id)}">Yes, record that they asked</button></details>` : ""}<p class="oa-said" role="status"></p>
</article>`;
}

function owedBlock(report) {
  const rows = report.refundsOwed || [];
  if (!rows.length) return "";
  const click = report.refundClick?.ready;
  return `<section><h2>Refunds owed</h2>
<p>No button here sends one. ${click ? `To send one: open <a href="${esc(refundClickUrl())}">the refund workflow</a>, tap Run workflow, and paste the code from our email about that refund. ` : "Approving from the email's code is not set up on this server. "}With the operator token: <code>POST /__operator/seller-ads/refund-approve</code> with <code>{"id": "the order"}</code> shows what is owed; adding <code>"live": true</code> sends it.</p>
${rows.map((r) => `<article class="oa-ad"><dl>${field("Amount", `${money(r.amount)}${r.currency && r.currency !== "usd" ? ` (${r.currency})` : ""}`)}${field("To", [r.to?.business, r.to?.email, r.to?.method || (r.to?.wallet ? "the wallet that paid" : "")].filter(Boolean).join(", "))}${field("State", r.state)}${field("Owed since", when(r.since))}${field("Send by", r.sendBy ? `${when(r.sendBy)}${r.overdue ? ", overdue" : ""}` : "")}${field("Last error", r.lastError)}${field("Order", r.id)}</dl></article>`).join("")}</section>`;
}

/** Unpaid orders whose last payment did not go through: the coarse outcome, its time and the attempts. Nothing here closes one. */
function failedBlock(report) {
  const f = report.failedPaymentDrafts, rows = f?.orders || [];
  if (!rows.length) return "";
  return `<section><h2>Payments that did not go through</h2>
<p>${esc(f.count)} in the last ${esc(f.withinDays)} days. ${NOT_CHARGED} Each order is still open, and its seller can try again. An order is never closed because a payment failed. Older ones that are still unpaid are listed too.</p>
${rows.map((r) => `<article class="oa-ad"><dl>${field("Site", r.host)}${field("Outcome", r.outcome)}${field("When", when(r.at))}${field("Attempts", String(r.attempts))}${field("Order", r.id)}</dl></article>`).join("")}</section>`;
}

/** The page, from the ads' report and the breakdown its income line is on (null when it could not be read). */
export function operatorSellerAdsPage(baseUrl, report, bySource = null) {
  const all = (report.ads || []).filter((a) => a.status !== "draft"), drafts = (report.ads || []).length - all.length;
  const ads = all.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status)); // the report's order, the newest first, within each state
  const life = sellerAdLine(bySource?.allTime), recent = sellerAdLine(bySource?.recent);
  const owed = (report.refundsOwed || []).reduce((n, r) => n + (Number(r.amount) || 0), 0);
  const stat = (k, v, s = "") => `<div class="oa-stat"><span>${esc(k)}</span><strong>${esc(v)}</strong><small>${esc(s)}</small></div>`;
  const net = (l, label) => stat(label, money(l?.netUsd), l && l.refundsSent ? `${l.orders} orders, ${money(l.grossUsd)} in, ${money(l.refundsSent.usd)} refunded${l.takenByBanksUsd > 0 ? `, ${money(l.takenByBanksUsd)} taken by banks` : ""}` : "could not be read");
  const free = report.freeWeeks;
  const extraCss = `
.oa{max-width:860px;margin:0 auto;padding:var(--sp-6) var(--sp-4)}
.oa h2{font-size:var(--fs-lg);margin:var(--sp-6) 0 var(--sp-3)}
.oa h3{font-size:var(--fs-base);margin:0 0 var(--sp-2);overflow-wrap:anywhere}
.oa h4{font-size:var(--fs-md);margin:var(--sp-3) 0 var(--sp-1)}
.oa-list{margin:0 0 var(--sp-3);padding-left:var(--sp-4);font-size:var(--fs-md);line-height:1.5}
.oa p{font-size:var(--fs-md);line-height:1.55;margin:0 0 var(--sp-3);overflow-wrap:anywhere}
.oa a{color:var(--accent)}
.oa code{font-family:var(--font-mono);font-size:var(--fs-sm);overflow-wrap:anywhere}
.oa-stats{display:grid;gap:var(--sp-3);grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin:0 0 var(--sp-4)}
.oa-stat,.oa-ad{background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-4)}
.oa-stat span,.oa-stat small{display:block;color:var(--muted);font-size:var(--fs-sm)}
.oa-stat strong{display:block;font-size:var(--fs-xl);margin:var(--sp-1) 0}
.oa-ad{margin:0 0 var(--sp-4)}
.oa-status{font-weight:400;color:var(--muted);font-size:var(--fs-sm)}
.oa-ad dl{margin:0 0 var(--sp-3);font-size:var(--fs-md)}
.oa-ad dl>div{display:grid;grid-template-columns:110px minmax(0,1fr);gap:var(--sp-3);padding:var(--sp-1) 0}
.oa-ad dt{color:var(--muted)}
.oa-ad dd{margin:0;overflow-wrap:anywhere}
.oa-act{border-top:1px solid var(--hairline);padding:var(--sp-2) 0}
.oa-act summary{cursor:pointer;font-weight:700;min-height:44px;display:flex;align-items:center}
.oa-act summary::before{content:"+";width:1.2em;color:var(--accent)}
.oa-act[open] summary::before{content:"-"}
.oa-act ul{margin:0;padding-left:var(--sp-4);font-size:var(--fs-md);line-height:1.55}
.oa-act label{display:block;font-size:var(--fs-sm);margin:0 0 var(--sp-3)}
.oa-act select,.oa-act input{display:block;width:100%;box-sizing:border-box;min-height:44px;margin-top:var(--sp-1);padding:var(--sp-2);font:inherit;font-size:var(--fs-lg);border:1px solid var(--control);background:var(--card);color:var(--ink)}
.oa-act .oa-tick{display:flex;gap:var(--sp-2);align-items:center;min-height:44px;font-size:var(--fs-md)}
.oa-act .oa-tick input{width:22px;height:22px;min-height:0;margin:0;flex:none}
.oa-act button{min-height:44px;padding:var(--sp-2) var(--sp-4);font:inherit;font-weight:700;border:1px solid var(--control);background:var(--card);color:var(--ink);cursor:pointer}
.oa-act button:disabled{opacity:.5;cursor:default}
.oa-warn,.oa-said{color:var(--warn)}
.oa-said:empty{display:none}
`;
  const body = `
<div class="oa">
<h1 class="ml-h1-display">Seller ads</h1>
<p><a href="/__operator">Back to operator</a> · <a href="/__operator/revenue-by-source">Revenue by source</a> · <a href="/__operator/seller-ads.json">JSON</a></p>
<div class="oa-stats">
${stat("Paid", report.paid, "ads paid for, all time")}${stat("Waiting", report.waiting, "paid or free, to be read")}${stat("Running", all.filter((a) => a.status === "active").length, `at most ${report.board?.max ?? ""}`)}${stat("Refunds owed", money(owed), owed ? "listed below" : "nothing is owed")}${net(life, "Net, all time")}${net(recent, `Net, last ${bySource?.recent?.days ?? 30} days`)}
</div>
<p>New ads are ${report.forSale ? "on sale" : "not on sale"}.${free ? ` Free weeks used: ${esc(free.used)} of ${esc(free.max)}${free.on ? "" : ", switched off"}.` : ""}${drafts ? ` ${esc(drafts)} unpaid ${drafts === 1 ? "order is" : "orders are"} not shown here.` : ""}</p>
<noscript><p class="oa-warn">Approve and Decline need JavaScript.</p></noscript>
${owedBlock(report)}
${failedBlock(report)}
<section><h2>Ads</h2>
${ads.map(card).join("\n") || "<p>No ad has been paid for yet.</p>"}</section>
</div>
<script src="/js/operator-seller-ads.js"></script>
${ledgerFooterCompact()}`;
  return ledgerShell({ title: "Operator · Seller ads - Agent402", description: "Agent402 operator dashboard - seller ads.", canonical: `${baseUrl}/__operator/seller-ads`, baseUrl, activePath: "__none__", extraCss, body });
}
