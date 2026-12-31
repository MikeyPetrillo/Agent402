// The newsletter switch and its one signup form, drawn in the site footer, on
// /changelog and /blog, on /newsletter, and as an unticked box beside a card
// purchase and on the balance page. Only the switch is read here, so the page
// chrome can import this file without the store (src/newsletter.js).
//
// Off unless NEWSLETTER=on and everything a bulk email needs is set: the
// sender, the mail provider that carries newsletters, the operator's name,
// postal address and contact (every form and every email shows them), and the
// newsletter's own link secret. With any one missing no form is drawn and no
// signup is taken; the unsubscribe links in mail already sent keep working
// while the secret is set (src/newsletter-routes.js).
import { escapeHtml as esc } from "./email-text.js";
import { operatorIdentity } from "./operator-identity.js";

export const NEWSLETTER_PATH = "/newsletter";
/** Which wording a reader agreed to; kept with the signup. Change it with the words below. */
export const NEWSLETTER_CONSENT = "2026-12-27.2";
export const NEWSLETTER_WHAT = "New tools, what agents are looking for, ways to use your credits, and offers from us. About once a week.";
/** The answer a signup gets, whatever the list holds for its address. */
const sentText = (wait) => `Check your inbox. If this address can be added, we'll email it a link to confirm. ${wait} We limit repeated requests, so signing up again does not make it faster. Look in spam too.`;
export const NEWSLETTER_SENT_TEXT = sentText("That usually takes minutes, but can take a while.");
/** The same while links wait in line: read from how many signups came in, never from the address (src/newsletter.js). */
export const NEWSLETTER_QUEUED_TEXT = sentText("Many people are signing up, so that can take up to 11 days.");
/** The same, to every address, for a network past its first signups of the day (SIGNUPS_PER_NETWORK) and only while its links do wait. */
export const NEWSLETTER_LATER_TEXT = sentText("Several people signed up from your network today, so that can take a few days.");

const trimmed = (v) => String(v || "").trim();
/** The key the newsletter's links and mailbox codes are made with: its own, so
 *  another feature's key can change without breaking a link already mailed. */
export const newsletterSecret = (env = process.env) => { const s = trimmed(env.NEWSLETTER_SECRET); return s.length >= 32 ? s : ""; };
/** The key before the last change of NEWSLETTER_SECRET, while codes and links made with it are still about; "" if
 *  unset, too short, or the same as the current one. */
export const newsletterPreviousSecret = (env = process.env) => { const s = trimmed(env.NEWSLETTER_SECRET_PREVIOUS); return s.length >= 32 && s !== newsletterSecret(env) ? s : ""; };
/** Who sends it: { name, postal, contact }, from the company settings every email footer uses. */
export function newsletterSender(env = process.env) {
  const who = operatorIdentity(env.BASE_URL, env);
  return { name: who.name && who.siteName && who.siteName !== who.name ? `${who.name} (${who.siteName})` : who.name, postal: trimmed(env.COMPANY_POSTAL_ADDRESS).split("\n").map(trimmed).filter(Boolean).join(", "), contact: who.contactEmail };
}
export const newsletterAsked = (env = process.env) => trimmed(env.NEWSLETTER).toLowerCase() === "on";
/** The settings still missing while NEWSLETTER=on, by name. */
export function newsletterNeeds(env = process.env) {
  const who = newsletterSender(env);
  return [...(trimmed(env.NEWSLETTER_FROM) || trimmed(env.EMAIL_FROM) ? [] : ["EMAIL_FROM"]), ...["RESEND_API_KEY", "COMPANY_POSTAL_ADDRESS"].filter((k) => !trimmed(env[k])), ...(newsletterSecret(env) ? [] : ["NEWSLETTER_SECRET (32 characters or more)"]), ...(who.name ? [] : ["OPERATOR_NAME"]), ...(who.contact ? [] : ["OPERATOR_CONTACT_EMAIL"])];
}
export const newsletterOn = (env = process.env) => newsletterAsked(env) && newsletterNeeds(env).length === 0;

let recordsHeld = false;
/** The store (src/newsletter.js) says whether it holds any address or do-not-mail code, each time it is read or written. */
export const noteNewsletterRecords = (held) => { recordsHeld = held === true; };
/** /privacy describes the newsletter while it is on, and after that while any record is held. */
export const newsletterTextServed = (env = process.env) => newsletterOn(env) || recordsHeld;

export const NEWSLETTER_SOURCES = Object.freeze(["footer", "changelog", "blog", "page", "thanks", "balance"]);

export const NEWSLETTER_CSS = `
.nl{font-family:var(--font-body);font-size:var(--fs-md);line-height:1.5;color:var(--muted);max-width:640px;}
.nl-t{display:block;font-weight:600;color:var(--ink);}
.nl-card{margin:var(--sp-6) 0;padding:var(--sp-4h) var(--sp-5);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);}
.nl-row{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin:var(--sp-2) 0 0;}
.nl-row input{flex:1 1 220px;min-width:0;min-height:44px;box-sizing:border-box;border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-family:var(--font-body);font-size:var(--fs-lg);padding:0 var(--sp-3);}
.nl-row input[aria-invalid="true"]{border-color:var(--bad);}
.nl-check{display:flex;align-items:flex-start;gap:var(--sp-2);min-height:24px;margin-top:var(--sp-2);color:var(--ink);cursor:pointer;}
.nl-check input{flex:none;width:20px;height:20px;margin:0;accent-color:var(--accent);}
.nl-hp{position:absolute;left:-9999px;}.nl-hp input{height:28px;}
.nl-msg{margin:var(--sp-2) 0 0;color:var(--ink);}
.nl-msg:empty{display:none;}
.nl-fine{margin:var(--sp-2) 0 0;font-size:var(--fs-sm);overflow-wrap:anywhere;}
.nl-fine a{color:var(--muted);text-decoration:underline;}
.mlc-foot .nl{padding-bottom:var(--sp-4);margin-bottom:var(--sp-4);border-bottom:1px solid var(--hairline);max-width:none;}
.mlc-foot .nl-row{max-width:460px;}
`;

/**
 * The signup form, or "" while the newsletter is off. It works as a plain form
 * post; /js/newsletter.js answers in place. `box` draws the unticked box a
 * buyer has to tick (the server refuses that form without it). `typed` is an
 * address just asked about ("Did you mean"): sent again, it is taken as it is.
 */
export function newsletterFormHtml({ source = "page", box = false, card = true, typed = "", env = process.env } = {}) {
  if (!newsletterOn(env)) return "";
  const src = NEWSLETTER_SOURCES.includes(source) ? source : "page";
  const id = `nl-${src}`, from = newsletterSender(env);
  return `<form class="nl${card ? " nl-card" : ""}" method="post" action="${NEWSLETTER_PATH}" data-newsletter>
  <input type="hidden" name="source" value="${esc(src)}">${typed ? `<input type="hidden" name="typed" value="${esc(typed)}">` : ""}
  ${box
    ? `<span class="nl-t">Want to hear when we add new tools?</span>
  <label class="nl-check"><input type="checkbox" name="agree" value="yes" required><span>Yes, email me Agent402 news. ${esc(NEWSLETTER_WHAT)}</span></label>
  <label class="nl-fine" for="${id}">Email for the news</label>`
    : `<label class="nl-t" for="${id}">Get Agent402 news by email</label>
  <span>${esc(NEWSLETTER_WHAT)}</span>`}
  <div class="nl-row"><input id="${id}" type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com" aria-describedby="${id}-m"><button class="btn btn-secondary" type="submit">Sign up</button></div>
  <div class="nl-hp" aria-hidden="true"><label>Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label></div>
  <p class="nl-msg" id="${id}-m" role="status"></p>
  <p class="nl-fine">From ${esc(from.name)}, ${esc(from.postal)}, <a href="mailto:${esc(from.contact)}">${esc(from.contact)}</a>. We email you a link to confirm first. You can unsubscribe at any time. <a href="/privacy">Privacy</a></p>
</form>`;
}
/** The form's script, once per page. */
export const newsletterScript = (env = process.env) => (newsletterOn(env) ? `<script src="/js/newsletter.js" defer></script>` : "");
