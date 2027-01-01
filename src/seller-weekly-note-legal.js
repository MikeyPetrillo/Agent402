// What /privacy and /terms say about the weekly seller note
// (src/seller-weekly-note.js), word for word as the owner approved it. The
// privacy text is shown while weeklyNoteTextServed(): the note is on, or it
// was switched off and an address or do-not-mail code is still held (every one
// is deleted within 30 days). The terms sentence is shown only while it is on.
// The page's date is then at least WEEKLY_NOTE_TERMS_DATE (never after today),
// and follows the day the switch moved (src/legal-switch-days.js). With
// neither, every function returns the page's own words unchanged.
// The first purchase email's sentences (src/seller-first-sale.js) are added
// the same way, by its own switch and its own date.
import { weeklyNoteOn } from "./seller-weekly-note-copy.js";
import { firstSaleMailOn } from "./seller-first-sale-copy.js";
import { legalSwitchDate } from "./legal-switch-days.js";

/** The date this wording carries: the release that ships it. */
export const WEEKLY_NOTE_TERMS_DATE = "2026-12-30";

/** The date of the first purchase email's sentences (SELLER_FIRST_SALE_MAIL, off by default). */
export const FIRST_SALE_TERMS_DATE = "2027-01-01";

let recordsHeld = false, firstSaleHeld = false;
/** The store says whether it holds any address or do-not-mail code, and any choice of the first purchase email, each time it is read or written. */
export const noteWeeklyNoteRecords = (held, first = false) => { recordsHeld = held === true; firstSaleHeld = first === true; };
const firstSaleTextServed = (env = process.env) => firstSaleMailOn(env) || (firstSaleHeld && weeklyNoteTextServed(env));
export const weeklyNoteTextServed = (env = process.env) => weeklyNoteOn(env) || recordsHeld;

export const WEEKLY_NOTE_PRIVACY = "If you own a listing and ask for its weekly note, we store the email address you give, the listing it is for and the public code from your proof file. We also store the version of the form's words you agreed to, the times you signed up and confirmed, and when notes were sent or missed. We use them only to send that note, and we delete the address when you unsubscribe. It is sent through Resend.";
export const WEEKLY_NOTE_RETENTION = `An unconfirmed address is deleted within 3 days of the link we send it. If the listing is removed or its proof file is gone or changed for 4 weeks in a row, we delete the address. If you press "Don't email me again" in the email that asks you to confirm, we keep a scrambled code made from the address, only so that we do not mail it again. To limit how many confirm emails one address can be sent, we keep a scrambled code made from the address, with the times we counted, for 30 days after the last confirm email we counted for it. If we end the weekly note, we delete every address within 30 days.`;
export const WEEKLY_NOTE_SEARCHERS = `A weekly seller note tells a seller how many searches in up to three of its own topics none of our own tools matched. Searches sent with record=false are left out. It is an approximate range per topic, such as "fewer than 10" or "10 to 24". It never holds your search, your address or who you are.`;
export const WEEKLY_NOTE_TERMS = "The weekly seller note is free and optional, its numbers are counts and not a promise of sales, and asking for it or stopping it does not change how a listing is ranked, routed or listed.";

export const FIRST_SALE_PRIVACY = "If you also ask for the first purchase email, we use the same address to send it, also through Resend. For it we store your choice, the version of the words you agreed to, when you asked and confirmed, and when the email was sent or why it was not. We delete these with the address. Unsubscribing stops both emails.";
export const FIRST_SALE_BUYERS = "We also use this record to send a seller that asked one email saying that our router bought a call from it for an outside buyer, and on which day. The email does not say who bought or what was asked. The seller has its own record of that call and of our payment.";
export const FIRST_SALE_TERMS = "The first purchase email is free and optional and is sent at most once. Asking for it or stopping it does not change how a listing is ranked, routed or listed.";
/** For buyers, the end of the item on the router's record while the email can be sent; empty keeps that item's own end. */
export const firstSaleBuyersSentence = (env = process.env) => (firstSaleMailOn(env) ? `. ${FIRST_SALE_BUYERS}` : "");

/** The /trust row while the note is on, as the newsletter's (src/newsletter-copy.js newsletterTrustRows). Ours to control, so /dpa does not list it. */
export const weeklyNoteTrustRows = (env = process.env) => (weeklyNoteOn(env) ? [{ category: "Weekly seller note", name: "Resend", providers: ["Resend"], controllerOnly: true, gets: `The seller's email address and the note's contents: the email with the link to confirm, ${firstSaleMailOn(env) ? "each note, and the first purchase email" : "and each note"}` }] : []);

const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
/** The item under "What we process, and why", beside the other forms that take an address. */
export const weeklyNotePrivacyItem = (env = process.env) => (weeklyNoteTextServed(env) ? `
  <li><b>Weekly seller note.</b> ${esc(WEEKLY_NOTE_PRIVACY)}${firstSaleTextServed(env) ? ` ${esc(FIRST_SALE_PRIVACY)}` : ""}</li>` : "");
/** The Retention sentences. */
export const weeklyNoteRetentionSentence = (env = process.env) => (weeklyNoteTextServed(env) ? ` ${esc(WEEKLY_NOTE_RETENTION)}` : "");
/** Where the search counts can appear: the end of the existing sentence. */
export const searchCountsAppearIn = (env = process.env) => (weeklyNoteTextServed(env) ? "a paid report or a weekly seller note" : "a paid report");
/** The line for people who search, after that sentence. */
export const weeklyNoteSearchersSentence = (env = process.env) => (weeklyNoteTextServed(env) ? ` ${esc(WEEKLY_NOTE_SEARCHERS)}` : "");
/** The paragraph in the terms' section on the published index, while the note is on. */
export const weeklyNoteTermsParagraph = (env = process.env) => (weeklyNoteOn(env) ? `
<p><b>The weekly seller note.</b> ${WEEKLY_NOTE_TERMS}${firstSaleMailOn(env) ? ` ${FIRST_SALE_TERMS}` : ""}</p>` : "");

const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** A rendered legal page with its date moved for this text. `records`: the page keeps text while records are held (/privacy). */
export function withWeeklyNoteDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10), records = false } = {}) {
  const on = weeklyNoteOn(env), served = records ? weeklyNoteTextServed(env) : on;
  return String(html).replace(DATE_LINE, (m, own) => {
    const d = legalSwitchDate(own, "SELLER_WEEKLY_NOTE", { on: served, textDate: WEEKLY_NOTE_TERMS_DATE, today });
    const w = records && !served ? legalSwitchDate(d, "seller-weekly-note-records", { on: false, today }) : d;
    const firstServed = records ? firstSaleTextServed(env) : firstSaleMailOn(env);
    const f = legalSwitchDate(w, "SELLER_FIRST_SALE_MAIL", { on: firstServed, textDate: FIRST_SALE_TERMS_DATE, today });
    return `last updated ${records && !firstServed ? legalSwitchDate(f, "seller-first-sale-records", { on: false, today }) : f}.`;
  });
}
