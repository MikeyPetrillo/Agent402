// The seller free preview link on the legal pages (the feature is
// src/seller-free-preview.js, its words src/seller-free-preview-copy.js).
//
// /terms prints one paragraph only while the switch is on, under the same date.
// /privacy prints one item while the switch is on OR this server still holds
// a link (freePreviewTextServed): turning the switch off stops new links and
// stops showing them, and the held ones are then deleted about 7 days later,
// so the item stays for as long as it describes something kept. Its text
// carries its own date, and the day it began or stopped printing is recorded
// (src/legal-switch-days.js), so the page's "last updated" follows it.
import { legalSwitchDate } from "./legal-switch-days.js";
import { FREE_PREVIEW_PRIVACY, FREE_PREVIEW_PRIVACY_DATE, FREE_PREVIEW_TERMS, freePreviewTextServed, freePreviewOn } from "./seller-free-preview-copy.js";

export const FREE_PREVIEW_LEGAL_SWITCH = "SELLER_FREE_PREVIEW";
/** The day the /terms paragraph began or stopped printing: the switch itself, recorded at boot (src/server.js). */
export const FREE_PREVIEW_TERMS_SWITCH = "SELLER_FREE_PREVIEW_TERMS";
/** The /terms paragraph in the section on the published index, only while the switch is on, else "". */
export function freePreviewTermsParagraph(env = process.env) {
  return freePreviewOn(env) ? `
<p>${FREE_PREVIEW_TERMS.replace(/&/g, "&amp;")}</p>` : "";
}
/** The /privacy list item while it applies, else "". */
export function freePreviewPrivacyItem(env = process.env) {
  return freePreviewTextServed(env) ? `
  <li>${FREE_PREVIEW_PRIVACY}</li>` : "";
}
const LEGAL_DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** A rendered /privacy page: its date is the latest of its own, the item's while it prints, and the day the item last began or stopped printing. `terms`: the page is /terms, whose paragraph prints only while the switch is on. */
export function withFreePreviewDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10), terms = false } = {}) {
  return String(html).replace(LEGAL_DATE_LINE, (m, own) => `last updated ${legalSwitchDate(own, terms ? FREE_PREVIEW_TERMS_SWITCH : FREE_PREVIEW_LEGAL_SWITCH, { on: terms ? freePreviewOn(env) : freePreviewTextServed(env), textDate: FREE_PREVIEW_PRIVACY_DATE, today })}.`);
}
