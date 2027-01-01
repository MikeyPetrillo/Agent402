// The first purchase email's switch and every word of it (src/seller-first-sale.js):
// the box beside the weekly note's opt-in, the lines the confirm email and the
// confirm and unsubscribe pages gain, and the email itself. The owner
// approved these words on 2026-12-31; changed words need a new yes before
// SELLER_FIRST_SALE_MAIL is set to on anywhere.
//
// Off unless SELLER_FIRST_SALE_MAIL=on and the weekly seller note is on
// (src/seller-weekly-note-copy.js weeklyNoteOn): it is an add-on to that note,
// asked for on the same form and stopped by the same link. Switched off, no box
// is drawn, nothing is sent and no page names it.
//
// The email holds the listing's host, the day and that the listing answered and
// was paid. Never who bought, a wallet or key, a tool, a task, an amount, a
// network, a time of day, or a word about ranking beyond that it changes none.
import { escapeHtml as esc, headerText } from "./email-text.js";
import { weeklyNoteOn, hostOf, noteDay, noteFrom, noteHtml } from "./seller-weekly-note-copy.js";

/** Which wording a seller agreed to; kept with the choice. Change it with the words below. */
export const FIRST_SALE_CONSENT = "2026-12-31.3";
export const firstSaleMailAsked = (env = process.env) => String(env.SELLER_FIRST_SALE_MAIL || "").trim().toLowerCase() === "on";
export const firstSaleMailOn = (env = process.env) => firstSaleMailAsked(env) && weeklyNoteOn(env);

/** The form field the box posts. */
export const FIRST_SALE_FIELD = "first_sale";
export const FIRST_SALE_BOX = "Also email me once, the first time your router buys from this listing for an outside buyer after I confirm this address.";
export const FIRST_SALE_FINE = "That email is sent at most once. It does not say who bought or what they asked for. If our record misses the purchase, or the email cannot go out within 3 days, none is sent. Unsubscribing stops both emails.";
/** /sell, after the weekly note's words, while this is on. */
export const SELL_FIRST_SALE = "Until our record shows a purchase from your listing, the same form also offers one email the first time our router buys from it for an outside buyer.";
/** Added to the confirm email and to the page behind its link, only when the box was ticked. */
export const FIRST_SALE_CONFIRM = "That request also asks for one email the first time our router buys from this listing for an outside buyer after you confirm.";
/** The unsubscribe page while the switch is on: one link stops both. */
export const FIRST_SALE_UNSUBSCRIBE = Object.freeze({
  heading: "Stop the weekly note and the first purchase email?",
  ask: "Press the button to stop the weekly note and the first purchase email for your listing. Your listing stays as it is.",
  done: "We deleted this address from the weekly note and the first purchase email for this listing. We will not send it either one again unless you sign up again. Your listing stays as it is.",
});

/** The one email. `boughtAt` gives a UTC day and nothing finer. */
export function buildFirstSaleEmail({ seller, boughtAt, statusUrl, unsubscribeUrl, sender = null }) {
  const host = hostOf(seller), { wrap, para, fine, fineLink } = noteHtml;
  const lead = `Our router bought one call from your listing ${host} for an outside buyer on ${noteDay(new Date(boughtAt).toISOString())}, UTC. Your listing answered and you were paid. This is the first our record shows since you confirmed this address.`;
  const more = "To see how many calls our router bought in the last 30 days, enter your secret on your status page:";
  const limits = "This email is sent once. It does not change how your listing is ranked or chosen.";
  const why = `You get this because you asked for it on your listing's status page and confirmed this address. Unsubscribe also stops the weekly note for this listing.${noteFrom(sender)}`;
  const html = wrap([ // design-tokens: literal-start (email HTML)
    para(esc(lead)), para(`${esc(more)} <a href="${esc(statusUrl)}" style="color:#0F5E43">${esc(statusUrl)}</a>`), para(esc(limits)),
    fine(`${esc(why)} ${fineLink(unsubscribeUrl, "Unsubscribe")}`),
  ].join("\n")); // design-tokens: literal-end
  return { subject: headerText(`Our router bought from your listing: ${host}`, 120), html, text: [lead, `${more} ${statusUrl}`, limits, `${why}\nUnsubscribe: ${unsubscribeUrl}`].join("\n\n") };
}
