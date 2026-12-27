// Chain chips: each settlement network named in plain text, never by its
// logo. A network's name identifies where a payment settles (nominative use);
// its logo is the owner's artwork, which several owners allow only unaltered
// or only in partnership content, so no logo is drawn anywhere on the site.
import { liveRails, railHasPage, railKey, countWord, onOwnRails } from "./rails.js";
import { onGatedRailOffered } from "./gated-rails.js";

// Canonical display order + labels, read from the live offer (src/rails.js
// liveRails(), primary rail first), so the chip rows cannot list or name a
// chain differently from the rails list, or show fewer chips than the count
// beside them. A live binding, re-read when a gated rail joins the offer.
// [key, name], and true for a network this site has no page for (src/rails.js).
const chainEntry = (r) => (railHasPage(r) ? [railKey(r), r.name] : [railKey(r), r.name, true]);
export let CHAIN_ORDER = liveRails().map(chainEntry);

/** The rail count in words, derived from the same list. */
export let RAIL_COUNT_WORD = countWord(CHAIN_ORDER.length);
const rederive = () => {
  CHAIN_ORDER = liveRails().map(chainEntry);
  RAIL_COUNT_WORD = countWord(CHAIN_ORDER.length);
};
onGatedRailOffered(rederive);
onOwnRails(rederive);

/** A chip's title: what the linked page holds, with no claim on the network's name. */
export const chainChipTitle = (name) => `${name}: Agent402 sellers and settlements`;

/**
 * The "settles on N networks" strip (N derived from the live offer): one plain-text
 * chip per network, each linking to that chain's page. Used on /sell.
 */
export function chainLogoStrip({ label = `Settles natively on ${countWord(CHAIN_ORDER.length)} network${CHAIN_ORDER.length === 1 ? "" : "s"}` } = {}) {
  const chips = CHAIN_ORDER.map(([slug, name, noPage]) =>
    `<${noPage ? "span" : `a href="/${slug}" title="${chainChipTitle(name)}"`} style="display:inline-flex;align-items:center;text-decoration:none;color:var(--ink);border:1px solid var(--hairline);padding:var(--sp-1) var(--sp-2);"><span style="font-family:var(--font-mono);font-size:var(--fs-sm);letter-spacing:.01em;">${name}</span></${noPage ? "span" : "a"}>`
  ).join("");
  return `<div class="chain-strip" style="padding:var(--sp-4h) 0;">
  <div class="ml-chain-strip-label" style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.16em;text-transform:uppercase;color:var(--muted);margin-bottom:var(--sp-3);">${label}</div>
  <div style="display:flex;flex-wrap:wrap;gap:var(--sp-2) var(--sp-3);align-items:center;">${chips}</div>
</div>`;
}
