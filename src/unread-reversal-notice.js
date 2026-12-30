// One mail to the operator for refunds and disputes the webhook has kept for a
// day because Stripe has not answered what they need (src/stripe-subscriptions.js
// listUnread). It says how many, since when and why, and where the list is: no
// payment, no amount, no customer. It goes the way the funding notice does
// (src/funding-notice.js): to our own mailbox, from our own site only, never to
// a public issue. The caller marks each row, so none is mailed twice. The same
// way for a payment event that keeps failing for hours (noteFailing there),
// and for a credits key whose mail was given up (src/credits.js keyMailCheck).
import { emailEnabled, sendEmail } from "./email.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";

const OWN_SITE = "https://agent402.tools";
const onOwnSite = () => { try { return new URL(String(process.env.BASE_URL || "")).origin === OWN_SITE; } catch { return false; } };
const word = (x) => String(x || "not known").replace(/[^A-Za-z0-9_. -]/g, "").slice(0, 60);

/** The mail for kept rows: [{ events, since, why }]. */
export function unreadReversalMail(rows) {
  const since = rows.map((r) => String(r.since || "")).sort()[0]?.slice(0, 10) || "not known", why = [...new Set(rows.map((r) => word(r.why)))].sort().join(", ");
  const text = `${rows.length} refund or dispute ${rows.length === 1 ? "event" : "events"} could not be finished for over a day, the oldest since ${since}. Last answer: ${why}.\n\nNothing was applied from a refund event's own figures; a dispute's hooks have run with the amount its event names. Each is read again every 15 minutes and finishes by itself once Stripe answers. A 401 or 403 means the Stripe key may not read charges, refunds or invoice payments.\n\nThe list is reversalsNotMatched at ${OWN_SITE}/__operator/monitors.json. No other mail is sent about these.\n`;
  return { subject: "Agent402 refunds or disputes waiting on Stripe", text, html: `<p>${text.trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n\n/g, "</p><p>")}</p>` };
}

/** The mail for payment events that keep failing: [{ event, type, tries, since }]. Stripe's own event ids and types, and nothing of what the events carry. */
export function failingEventMail(rows) {
  const list = rows.slice(0, 20).map((r) => `${word(r.event)}: ${word(r.type)}, ${Number(r.tries) || 0} tries since ${String(r.since || "").slice(0, 16).replace("T", " ")} UTC`).join("\n");
  const text = `${rows.length} payment ${rows.length === 1 ? "event" : "events"} from Stripe still could not be stored hours after the first try, so what ${rows.length === 1 ? "it does" : "they do"} (a purchase, a refund or a dispute) has not been applied.\n\n${list}${rows.length > 20 ? `\nand ${rows.length - 20} more` : ""}\n\nStripe sends each again for about three days, then stops. The server log names the short error code of each try. Once the cause is fixed, an event can be sent again from the Stripe dashboard (Developers, Webhooks). Each event is mailed about once.\n`;
  return { subject: "Agent402 payment events that keep failing", text, html: `<p>${text.trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</p>` };
}
export const sendFailingEventNotice = (rows, o = {}) => sendUnreadReversalNotice(rows, { ...o, mail: failingEventMail });

/** The mail for a credits key whose own mail was refused too often to try again: [{ keyId, tries }]. Key ids only: no address, no key. */
export function keyMailGivenUpMail(rows) {
  const list = rows.slice(0, 20).map((r) => `key id ${word(r.keyId)}: refused ${Number(r.tries) || 0} times`).join("\n");
  const text = `The mail that tells a buyer how to get a credits key was not accepted by the mail provider each time it was tried, so it is tried no more. The address may no longer take mail, or our mail provider may have been down.\n\n${list}\n\nThe payment was applied and the balance is unchanged; the key was not switched off. The buyer may have no mail from us and may write in. No other mail is sent about this.\n`;
  return { subject: "Agent402 credits key mail that could not be delivered", text, html: `<p>${text.trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</p>` };
}
export const sendKeyMailGivenUpNotice = (rows, o = {}) => sendUnreadReversalNotice(rows, { ...o, mail: keyMailGivenUpMail });

/** Send it. Resolves true when sent, false when it was not (email is off on our own site today, or the send
 *  failed: the caller tries again at its next reading), and null when this server sends no such mail at all. */
export async function sendUnreadReversalNotice(rows, { ours = onOwnSite, mails = emailEnabled, mail = unreadReversalMail, send = (m) => sendEmail({ to: COMPANY_MAILBOXES.operator, ...m }) } = {}) {
  if (!rows?.length || !ours()) return null;
  if (!mails()) return false;
  return (await send(mail(rows))) === true;
}
