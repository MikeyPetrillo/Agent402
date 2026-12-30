// The one ad a page people read may carry (the homepage, /marketplace,
// /marketplace/tools and the chain pages) and the list of running ads on
// /sponsored: the card of /search (src/search-page.js) with "Sponsored" before
// its label.
//
// The pages are built with no ad and kept as before, so nothing here is ever in
// a kept page: the ad is put into the page as it is sent, chosen from the ads
// that run at that moment, and that answer is sent `private, no-cache`
// (AD_CACHE): a shared cache never holds it, and a browser asks again before it
// shows it again. So an ad that ended, was paused or failed its check is gone
// from the next answer, and each showing counted is one page sent to one
// browser. While any ad runs, a page sent without one is not kept by a shared
// cache either, or that copy would stand in the ad's place (sendAdPage,
// src/server.js). While a place is for sale and no ad takes it, the page
// carries our own notice that it can be bought (withHouseCard), the one of /search.
import { adCard, AD_CSS, houseCard, HOUSE_CSS } from "./search-page.js";
import { styleTag } from "./style-hash.js";

/** The Cache-Control of an answer that carries an ad. */
export const AD_CACHE = "private, no-cache";
/** Where the box goes, by page: below the page's own first actions and above its listings. A page without its place gets no ad. */
const SLOTS = Object.freeze({
  home: /\n<section class="hm-start"/,
  marketplace: /\n {2}<div class="[^"]*\bmkt-stats\b/,
  tools: /\n<table class="ix">/,
  // After the "start here" box of the page's first column.
  chain: /(?<=>browse sellers<\/a>\s*<\/div>\s*<\/div>)\n/,
  // The request board (src/request-board-page.js), only while REQUEST_BOARD_BUY is on: above its open requests.
  board: /\n<section class="rb-open"/,
});
const PLACE_CSS = `.sp-group{margin:var(--sp-4) 0 0;}
.sp-spot-home{max-width:1180px;margin:0 auto;padding:0 var(--sp-6) var(--sp-6);}
.sp-spot-home .sp-group{margin:0;}
@media (max-width:640px){.sp-spot-home{padding-left:var(--sp-4);padding-right:var(--sp-4);}}
.sp-spot-tools{margin:0 0 var(--sp-4);}
.sp-spot-board{margin:var(--sp-5) 0 0;}
`;
export const SPOT_CSS = `${PLACE_CSS}.sl-body .sp-ad p{margin:0;}
.sl-body .sp-ad .sp-ad-words{font-size:var(--fs-base);margin:var(--sp-3) 0 0;}
.sl-body .sp-ad .sp-price{font-size:var(--fs-base);}
.sl-body .sp-ad .sp-ad-note{font-size:var(--fs-sm);line-height:1.55;}
${AD_CSS}`;
/** Our own line that an ad can be bought (sellerAdMention, src/seller-ads-copy.js): left out of a page that carries a card. */
const MENTION = /<p data-seller-ad-mention[^>]*>[\s\S]*?<\/p>/g;
/** The card of /search, its label opened by the word people know: "Sponsored. Ad: paid for by ...". */
const spotCard = (ad) => adCard(ad).replace('<h2 class="sp-ad-label">', () => '<h2 class="sp-ad-label">Sponsored. ');

/**
 * `html` with the ad `pick()` answers in its place, or null when the page has no
 * place or no ad fits. `pick` is asked only once the place is found, so an ad is
 * never counted on a page that could not show it.
 */
export function withPageAd(html, kind, pick) {
  return withCard(html, kind, () => spotCard(pick()), SPOT_CSS);
}

/** The chain page's first column is narrow at every width, so the notice is stacked there as on a phone. */
const HOUSE_SPOT_CSS = `${PLACE_CSS}${HOUSE_CSS}.sl-body .sp-house p{margin:0;}
.sp-spot-chain .sp-house{grid-template-columns:minmax(0,1fr);}
.sp-spot-chain .sp-house-offer{justify-content:space-between;border-left:0;padding-left:0;border-top:1px dashed var(--dash);padding-top:var(--sp-4);}
`;
/** `html` with our own notice that its place is for sale (`space`: { price, days, href }), or null when it has no place or none is for sale. It is no ad, and nothing is counted. */
export function withHouseCard(html, kind, space) {
  return space ? withCard(html, kind, () => houseCard(space), HOUSE_SPOT_CSS) : null;
}

function withCard(html, kind, make, css) {
  const at = html.search(SLOTS[kind]), head = html.indexOf("</head>");
  if (at < 0 || head < 0 || head > at) return null;
  const card = make();
  if (!card) return null;
  const plain = (s) => s.replace(MENTION, "");
  return `${plain(html.slice(0, head))}${styleTag(css)}${plain(html.slice(head, at))}\n<div class="sp-spot-${kind}">${card}</div>${plain(html.slice(at))}`;
}

/** What a marketplace page is about, as an ad is matched to it: its search text, else its category. Null: no topic. A chain is matched to what an ad's address takes payment on, never to its words (pageAd's `network`, src/seller-ads.js). */
export const marketTopic = ({ search = "", category = "" } = {}) => [search, category].map((v) => String(v || "").trim()).find(Boolean) || null;

/** The cards of /sponsored's "Running now" (`ads`: createSellerAds().listed()). */
export const runningCards = (ads) => ads.map(spotCard).join("\n");
