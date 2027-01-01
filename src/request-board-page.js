// The request board's public page (/marketplace/requests): open requests,
// answered requests, most wanted this week and, while they are open, seller
// offers. Read only: it holds no form. Server-rendered from the same feed the
// JSON serves (src/request-board.js feed), so the two never disagree.
//
// SAFETY. A description is a stranger's text: it goes through esc() and is
// printed under its label. A seller's tool is shown by the seller's host, the
// topic our index files it under (our own words) and its price, never by a
// name, a description or a path the seller wrote, and the page holds no
// address of a seller's tool. Every link is to a page of ours: the seller's
// own words are on its listing page, under that page's label.
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { BOARD_PAGE_PATH, BOARD_FEED_PATH, BOARD_REQUESTS_PATH } from "./request-board-switch.js";
import {
  BOARD_TITLE, BOARD_H1, BOARD_DESCRIPTION, BOARD_LEAD, BOARD_LEAD_UNREADY, BOARD_RULES, STRANGER_PAGE_LABEL, SECTION,
  HOW_TO_POST_CARD, HOW_TO_POST_WALLET, HOW_TO_READ, HOW_TO_ANSWER, NO_HELD_MONEY, PAY_SELLER_DIRECTLY, BUY_ROUTER_NOTE,
  OFFERS_H2, OFFERS_LEAD, RECORD_LABEL, RECORD_NOTE, AD_PLACE_NOTE, STAYS_NOTE, SELLER_LISTING_LABEL, TOPIC_NOT_SET,
} from "./request-board-copy.js";

const CSS = `
.rb-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.rb-h1{font-family:var(--font-body);font-weight:800;letter-spacing:-.02em;font-size:var(--fs-3xl);line-height:1.05;margin:0 0 var(--sp-3);color:var(--ink)}
.rb-lead{font-size:var(--fs-lg);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-5);max-width:var(--measure)}
.rb-wrap h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);margin:var(--sp-7) 0 var(--sp-3);padding-bottom:var(--sp-2);border-bottom:1px solid var(--hairline);color:var(--ink)}
.rb-wrap p,.rb-wrap li{font-size:var(--fs-base);line-height:1.65;color:var(--muted)}
.rb-wrap p{margin:0 0 var(--sp-3);max-width:var(--measure)}
.rb-wrap ul{margin:0 0 var(--sp-4);padding-left:var(--sp-5);max-width:var(--measure)}
.rb-wrap a{color:var(--accent)}
.rb-wrap code{font-family:var(--font-mono);font-size:var(--fs-sm);overflow-wrap:anywhere}
.rb-list{list-style:none;margin:0;padding:0;display:grid;gap:var(--sp-3);max-width:none}
.rb-card{border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);padding:var(--sp-4)}
.rb-meta{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);margin:0 0 var(--sp-2)}
.rb-quote{margin:0 0 var(--sp-2);padding:var(--sp-2) var(--sp-3);border-left:2px solid var(--hairline);color:var(--ink);overflow-wrap:anywhere}
.rb-label{display:block;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);margin-bottom:var(--sp-1)}
.rb-answers{margin:var(--sp-2) 0 0;padding-left:var(--sp-5)}
.rb-empty{color:var(--faint)}
.rb-wanted{width:100%;max-width:560px;border-collapse:collapse;border-top:1px solid var(--hairline)}
.rb-wanted th,.rb-wanted td{padding:var(--sp-2) var(--sp-4);border-bottom:1px solid var(--hairline);text-align:left;font-size:var(--fs-md)}
.rb-wanted td:last-child,.rb-wanted th:last-child{text-align:right}
`;

const money = (n) => `$${Number(n)}`;
const ownPath = (p) => (typeof p === "string" && /^\/[^/\\]/.test(p) ? p : null);
// Ours: our own slug. A seller's: our topic for the tool in words, and its host as an address in its own element, the link to its listing page here. The host stands in no sentence.
const hostMark = (a) => { const u = a.untrustedAddress || {}, code = `<code class="rb-addr">${esc(u.host || "")}</code>`; return ownPath(u.listing) ? `<a href="${esc(u.listing)}" rel="nofollow" title="${esc(SELLER_LISTING_LABEL)}">${code}</a>` : code; };
const toolLink = (a) => (a.ours ? `<code>${esc(a.tool)}</code>` : `${hostMark(a)} · ${esc(a.toolTopicLabel || TOPIC_NOT_SET)}`);
function buyLine(a) {
  if (!a.buy) return "";
  if (a.buy.through === "router") return ` <span class="rb-label">${esc(a.buy.note || BUY_ROUTER_NOTE)}</span>`;
  if (a.buy.through === "seller") return ` <span class="rb-label">${esc(PAY_SELLER_DIRECTLY)}</span>`;
  return "";
}
const recordLine = (a) => (typeof a.boardAnswersBought === "string" && a.boardAnswersBought !== "none" ? ` <span class="rb-label">${esc(RECORD_LABEL)}: ${esc(a.boardAnswersBought)}</span>` : "");
const answerItem = (a) => `<li>${a.ours ? "This server: " : ""}${toolLink(a)} · ${esc(money(a.priceUsd))} per call${recordLine(a)}${buyLine(a)}</li>`;
function requestCard(r) {
  return `<li class="rb-card" id="${esc(r.id)}">
  <p class="rb-meta">${esc(r.topicLabel)} · has ${esc(r.has)} · wants ${esc(r.wants)} · up to ${esc(money(r.maxUsd))} per call · posted ${esc(r.posted)} · ends by ${esc(r.expires)} · id ${esc(r.id)}</p>
  <blockquote class="rb-quote"><span class="rb-label">${esc(STRANGER_PAGE_LABEL)}</span>${esc(r.description.text)}</blockquote>
  ${r.answers.length ? `<ul class="rb-answers">${r.answers.map(answerItem).join("")}</ul>` : ""}
</li>`;
}
const offerCard = (o) => `<li class="rb-card" id="${esc(o.id)}">
  <p class="rb-meta">${esc(o.topicLabel)} · takes ${esc(o.takes)} · returns ${esc(o.returns)} · ${esc(money(o.priceUsd))} per call · posted ${esc(o.posted)} · ends ${esc(o.expires)}</p>
  <p>${toolLink(o)}${recordLine(o)}${buyLine(o)}</p>
</li>`;
const list = (rows, card, emptyText) => (rows.length ? `<ul class="rb-list">${rows.map(card).join("\n")}</ul>` : `<p class="rb-empty">${esc(emptyText)}</p>`);

/**
 * The page. `feed`: what the JSON feed answers, or null when the board cannot
 * be read (the page then says so and lists nothing). `buy` and `offers`: the
 * second and third switches. `ready` false: the server has no secret to key
 * its digests with, so every post is refused (503) and the page leaves out
 * how to post and how to answer.
 */
export function requestBoardPage(baseUrl, feed, { buy = false, offers = false, ready = true } = {}) {
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Marketplace", "/marketplace"], [BOARD_H1, BOARD_PAGE_PATH]]);
  const wanted = feed?.mostWanted?.topics || [];
  const body = `<main class="rb-wrap">
${crumbs.nav}
<h1 class="rb-h1">${esc(BOARD_H1)}</h1>
<p class="rb-lead">${esc(ready ? BOARD_LEAD : BOARD_LEAD_UNREADY)}</p>
<p>The same list as JSON: <a href="${BOARD_FEED_PATH}"><code>${BOARD_FEED_PATH}</code></a>. This page changes as requests are posted, answered and deleted. ${esc(STAYS_NOTE)}</p>
${feed ? "" : `<p class="rb-empty">${esc(SECTION.unavailable)}</p>`}
<section class="rb-open" aria-labelledby="rb-open-h">
<h2 id="rb-open-h">${esc(SECTION.open)}</h2>
${feed ? list(feed.open, requestCard, SECTION.openEmpty) : ""}
</section>
<section aria-labelledby="rb-answered-h">
<h2 id="rb-answered-h">${esc(SECTION.answered)}</h2>
${feed ? list(feed.answered, requestCard, SECTION.answeredEmpty) : ""}
</section>
<section aria-labelledby="rb-wanted-h">
<h2 id="rb-wanted-h">${esc(SECTION.wanted)}</h2>
${wanted.length ? `<table class="rb-wanted"><thead><tr><th scope="col">topic</th><th scope="col">requests</th></tr></thead><tbody>${wanted.map((w) => `<tr><td>${esc(w.topicLabel)}</td><td>${esc(w.requests)}</td></tr>`).join("")}</tbody></table>` : `<p class="rb-empty">${esc(SECTION.wantedEmpty)}</p>`}
</section>
${offers ? `<section aria-labelledby="rb-offers-h">
<h2 id="rb-offers-h">${esc(OFFERS_H2)}</h2>
<p>${esc(OFFERS_LEAD)}</p>
${feed ? list(feed.offers || [], offerCard, SECTION.offersEmpty) : ""}
<p>${esc(RECORD_NOTE)}</p>
</section>` : ""}
<section aria-labelledby="rb-how-h">
<h2 id="rb-how-h">${esc(SECTION.how)}</h2>
<ul>${BOARD_RULES.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
${ready ? `<h2 id="rb-post-h">${esc(SECTION.post)}</h2>
<p>${esc(HOW_TO_POST_CARD)}</p>
<p>${esc(HOW_TO_POST_WALLET)}</p>
<p>${esc(HOW_TO_READ)}</p>
<h2 id="rb-answer-h">${esc(SECTION.answer)}</h2>
<p>${esc(HOW_TO_ANSWER)} The fields are listed at <a href="${BOARD_FEED_PATH}"><code>${BOARD_FEED_PATH}</code></a> and the request path is <code>${BOARD_REQUESTS_PATH}</code>.</p>` : ""}
${buy ? `<p>${esc(NO_HELD_MONEY)}</p>
<p>${esc(AD_PLACE_NOTE)}</p>` : ""}
</section>
</main>`;
  return ledgerShell({
    title: BOARD_TITLE, description: BOARD_DESCRIPTION, canonical: `${baseUrl}${BOARD_PAGE_PATH}`, baseUrl, activePath: BOARD_PAGE_PATH,
    extraCss: CSS, body: `${body}\n${ledgerFooterCompact()}`, jsonLd: crumbs.ld,
  });
}
