// What /privacy and /trust say about the newsletter (src/newsletter.js). The
// privacy text is shown while newsletterTextServed(): the newsletter is on, or
// it was switched off and any address or do-not-mail code is still held. The
// lines about a form or a send are shown only while it is
// on. The page's date is then at least NEWSLETTER_TERMS_DATE (never after
// today). With neither, every function returns the page's own words unchanged.
import { newsletterOn, newsletterAsked, newsletterTextServed } from "./newsletter-form.js";
import { legalSwitchDate } from "./legal-switch-days.js";
import { weeklyNoteOn } from "./seller-weekly-note-copy.js";
import { firstSaleMailOn } from "./seller-first-sale-copy.js";
import { PENDING_TTL_MS, SIGNUP_KEEP_MS } from "./newsletter.js";

/** The day this wording was written. */
export const NEWSLETTER_TERMS_DATE = "2026-12-27";
const DAYS = Math.round(PENDING_TTL_MS / 86_400_000), KEEP = Math.round(SIGNUP_KEEP_MS / 86_400_000);

const STORED = "which form you used (for example, the site footer), the version of the form's words you agreed to and the times you signed up and confirmed";
/** The item under "What we process, and why". */
export function newsletterPrivacyItem(env = process.env) {
  if (!newsletterTextServed(env)) return "";
  // On with a setting missing is a pause, not an end: only the switch starts the 30 days.
  if (!newsletterAsked(env)) return `
  <li><b>Newsletter.</b> We have stopped the newsletter and take no new signups. If you signed up for it, we still hold the address you gave, ${STORED}. We delete the list within 30 days of stopping. The unsubscribe link in an issue you have still works.</li>`;
  return `
  <li><b>Newsletter.</b> If you enter an email in a form that offers Agent402 news, we store that address, ${STORED}. We send you a link first, and you join the list only when you press the button on the page it opens. The newsletter goes out about once a week and can include offers from us. When it says what agents are looking for, it does so in our own words and never quotes a request. It is sent through Resend. We do not track whether you open it or what you click in it. Every issue has an unsubscribe link to a page with a button, and the unsubscribe button a mail app offers does the same. The email with the link to confirm also lets you say that you want no more of them. Buying something never adds you to the list, and we do not use the address for anything else or share it with anyone except the providers that send our mail and store our data. If we end the newsletter, we delete the list within 30 days.</li>`;
}

/** The Retention sentence. */
export function newsletterRetentionSentence(env = process.env) {
  if (!newsletterTextServed(env)) return "";
  return ` A newsletter address is kept until you unsubscribe, when it is deleted; an unconfirmed signup is deleted within ${DAYS} days of the last link we send it, and in any case within ${KEEP} days of the signup (when many people sign up at once, a signup can wait some days for its link). After you unsubscribe we keep a scrambled code made from the address (a keyed hash), only so that we do not mail it again unless you sign up again. If you press "Don't email me again" in the email that asks you to confirm, we delete the address and keep the same kind of code, so that no later signup mails it unless you write to us and ask us to lift that. If we end the newsletter, we delete the addresses and the codes within 30 days.`;
}

/** The rate-limit counters' other day-long window: a network's signups (createNetworkDay, src/newsletter-routes.js). */
export const newsletterCounterWords = (env = process.env) => (newsletterOn(env) ? " and for newsletter signups from one network" : "");

/** The /trust row while the newsletter is on. Ours to control, so /dpa does not list it. */
export const newsletterTrustRows = (env = process.env) => (newsletterOn(env) ? [{ category: "Newsletter", name: "Resend", providers: ["Resend"], controllerOnly: true, gets: "The address and the message: the email with the link to confirm, and each issue" }] : []);

/** "Free email alerts are the form that takes an address", with the newsletter's and the weekly seller note's beside it. */
export const addressFormsWords = (env = process.env) => (weeklyNoteOn(env)
  ? `Free email\nalerts${newsletterOn(env) ? ", the newsletter" : ""} and the weekly seller note are the forms that take an address, and each\nsays so where you enter it`
  : newsletterOn(env)
  ? "Free email\nalerts and the newsletter are the forms that take an address, and each\nsays so where you enter it"
  : "Free email\nalerts are the form that takes an address, and it\nsays so where you enter it");
export const newsletterMailProviderWords = (env = process.env) => (newsletterOn(env) ? " The newsletter is sent through Resend." : "");
export const newsletterConsentWords = (env = process.env) => (firstSaleMailOn(env)
  ? (newsletterTextServed(env)
    ? { what: "for email alerts, the newsletter, the weekly seller note and the first purchase email", where: "in every alert, every issue, every note and the first purchase email" }
    : { what: "for email alerts, the weekly seller note and the first purchase email", where: "in every alert, every note and the first purchase email" })
  : weeklyNoteOn(env)
  ? (newsletterTextServed(env)
    ? { what: "for email alerts, the newsletter and the weekly seller note", where: "in every alert, every issue and every note" }
    : { what: "for email alerts and the weekly seller note", where: "in every alert and every note" })
  : newsletterTextServed(env)
  ? { what: "for email alerts and the newsletter", where: "in every alert and every issue" }
  : { what: "for email alerts", where: "in every alert" });

const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
export function withNewsletterDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  // Held no more: the day the last record went is the day this text did.
  const served = newsletterTextServed(env);
  return String(html).replace(DATE_LINE, (m, own) => {
    const d = legalSwitchDate(own, "NEWSLETTER", { on: served, textDate: NEWSLETTER_TERMS_DATE, today });
    return `last updated ${served ? d : legalSwitchDate(d, "newsletter-records", { on: false, today })}.`;
  });
}
