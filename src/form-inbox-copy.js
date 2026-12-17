// What the legal pages and the changelog say about form inboxes
// (src/form-inbox.js), each read from the switch (src/form-inbox-switch.js):
//   - /privacy, /terms and /dpa describe the processing while inboxes may hold
//     data (formInboxDataServed: FORM_INBOX on or closing, with its key), and
//     then print the latest of their own date, FORM_INBOX_TERMS_DATE and the
//     day the switch was turned on (src/legal-switch-days.js);
//   - copy that offers an inbox (the changelog) reads formInboxOffered: the
//     switch on and credits on sale, since an inbox is paid from credits only.
// Unset, every function here returns the empty string and no page names it.
import { formInboxEnabled, formInboxDataServed, FORM_INBOX_TERMS_DATE } from "./form-inbox-switch.js";
import { legalSwitchDate } from "./legal-switch-days.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { FORM_INBOX_DAYS, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS, MAX_POSTS_PER_NETWORK, PER_ADDRESS_PER_DAY } from "./form-inbox.js";

export { FORM_INBOX_TERMS_DATE };

/** True while a new inbox is sold: the switch on and credits on sale. */
export function formInboxOffered(env = process.env) {
  return formInboxEnabled(env) && creditsSalesEnabled();
}

/** The /privacy item under "What we process, and why". */
export function formInboxPrivacyItem(env = process.env) {
  if (!formInboxDataServed(env)) return "";
  return `  <li><b>Form inboxes.</b> When a site sends its form to a form inbox, we store what the form's visitor submits (only the fields the
  inbox's owner allowed, as text) and the time it arrived. For this data the inbox's owner is the controller and we are its processor: we keep it
  only to show it to whoever holds the inbox's read key, and we send the owner a daily notice that counts new submissions, with no submitted
  value in it, to the email the owner signed in with to buy credits. When the owner names a webhook address, we also send each submission, as
  stored, to that address in a signed request, and retry a few times when it does not answer; nothing else is sent there. To limit how often one network address can post (at most ${PER_ADDRESS_PER_DAY} a day),
  we read the visitor's address and keep only a keyed hash of its network, in memory, for at most a day; the address itself is never stored. With
  each submission we keep a 16-bit tag of a keyed hash of the visitor's network, which cannot name an address, only so one network holds at most
  ${MAX_POSTS_PER_NETWORK} of an inbox's places; nothing else about the visitor is kept. A form inbox refuses fields that ask for passwords, payment card numbers or government id numbers. Text in a post that
  looks like a payment card number, a US social security number, a private key (an armored key, or a wallet's secret key in hex or base58, so a
  transaction hash or signature of that length too) or a wallet recovery phrase, read in each field and across the post's fields, is replaced with a
  note saying what kind of text was removed before the post is stored, and the visitor's confirmation says so; the removed text itself is never
  stored, logged or emailed, and the owner's daily count says only how many posts had text removed. If the owner turned on a
  bot check, the visitor's check token goes to Cloudflare, under the owner's own Turnstile account, to verify it; the visitor's address is not sent
  with it. The owner's Turnstile secret is kept encrypted and is never shown again. A visitor who wants a submission removed should ask the site that
  showed the form; if that site cannot be reached, write to us at the address below with the form's address and the time you submitted, and we
  delete it.</li>
`;
}

/** The /privacy Retention sentence. */
export function formInboxRetentionSentence(env = process.env) {
  if (!formInboxDataServed(env)) return "";
  return ` A form inbox submission is deleted ${DEFAULT_RETENTION_DAYS} days after it arrives (the inbox's owner may choose from 1 to ${MAX_RETENTION_DAYS} days), or at once when the owner deletes it or the whole inbox; an inbox takes posts for ${FORM_INBOX_DAYS} days and its record is deleted once its last submission's time has passed. A nightly backup made before a deletion keeps a copy until that backup is deleted. An inbox kept under a records hold (a valid legal request) is deleted when the hold ends.`;
}

/** The /terms item. */
export function formInboxTermsItem(env = process.env) {
  if (!formInboxDataServed(env)) return "";
  return `  <li><b>Form inboxes:</b> If you make a form inbox, you are the controller of what your visitors submit to it, and we process it for you under the <a href="/dpa">Data Processing Addendum</a>. You tell your visitors, on the page that shows the form, who receives what they submit and why, and you have a lawful basis to collect it. Do not use a form inbox to collect passwords, payment card numbers, government id numbers, health data, or anything from children under 13, and do not use it to impersonate anyone or to collect credentials. You keep the read key secret; whoever holds it can read, export and delete the inbox. We may disable an inbox that breaks these terms or that we are asked to take down for a lawful reason, keep its submissions under a records hold for as long as a valid legal request requires, and report its use where the law requires it. Report an inbox to <a href="mailto:help@agent402.tools">help@agent402.tools</a>.</li>
`;
}

/** /dpa section 2, subject matter: a clause added to the list item. */
export function formInboxDpaSubject(env = process.env) {
  if (!formInboxDataServed(env)) return "";
  return " For a form inbox you make, the processing is storing what your visitors submit to it, showing it to the holder of its read key, sending you a daily count of new submissions and, when you name a webhook address, sending each submission to it.";
}
/** /dpa section 2, data subjects. */
export function formInboxDpaSubjects(env = process.env) {
  if (!formInboxDataServed(env)) return "";
  return " For a form inbox, the data subjects are your form's visitors, and the data is the fields you allowed, as they submit them.";
}
/** /dpa section 2, duration. */
export function formInboxDpaDuration(env = process.env) {
  if (!formInboxDataServed(env)) return "";
  return ` Form inbox submissions until the retention you chose for the inbox (${DEFAULT_RETENTION_DAYS} days unless you chose from 1 to ${MAX_RETENTION_DAYS}) or until you delete them, except while an inbox is kept under a records hold.`;
}
/** /dpa section 5, a recipient the owner names. */
export function formInboxDpaRecipient(env = process.env) {
  if (!formInboxDataServed(env)) return "";
  return `  <li><b>Your bot check.</b> A form inbox you set up with your own Turnstile secret sends each visitor's check token to Cloudflare under your own Turnstile account, to verify it.</li>
  <li><b>Your webhook.</b> A form inbox you set up with a webhook address sends each submission, as stored, to that address, which you choose and control.</li>
`;
}

const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** A rendered legal page: its "last updated" date is the latest of its own, FORM_INBOX_TERMS_DATE while inboxes may hold data, and the day that last changed (never a date after today). */
export function withFormInboxDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  return String(html).replace(DATE_LINE, (m, own) => `last updated ${legalSwitchDate(own, "FORM_INBOX", { on: formInboxDataServed(env), textDate: FORM_INBOX_TERMS_DATE, today })}.`);
}
