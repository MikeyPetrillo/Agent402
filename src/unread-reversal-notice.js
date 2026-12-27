// One mail to the operator for refunds and disputes the webhook has kept for a
// day because Stripe has not answered what they need (src/stripe-subscriptions.js
// listUnread). It says how many, since when and why, and where the list is: no
// payment, no amount, no customer. It goes the way the funding notice does
// (src/funding-notice.js): to our own mailbox, from our own site only, never to
// a public issue. The caller marks each row, so none is mailed twice.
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

/** Send it. Resolves true when sent, false when it was not (email is off on our own site today, or the send
 *  failed: the caller tries again at its next reading), and null when this server sends no such mail at all. */
export async function sendUnreadReversalNotice(rows, { ours = onOwnSite, mails = emailEnabled, send = (m) => sendEmail({ to: COMPANY_MAILBOXES.operator, ...m }) } = {}) {
  if (!rows?.length || !ours()) return null;
  if (!mails()) return false;
  return (await send(unreadReversalMail(rows))) === true;
}
