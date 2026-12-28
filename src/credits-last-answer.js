// "Your last answer": a run whose page was closed or reloaded is shown again.
//
// CREDITS_LAST_ANSWER=on (anything else: off, and nothing below is kept). The
// browser keeps a small record of each run whose answer may still be read, in
// localStorage: the press's random id, the tool, its price and the time
// (assets/js/credits-run.js; a tab also keeps the ids of its own runs while it
// is open). On return the page names a press to POST /credits/account/run/again, signed in, and the
// runner (src/credits-start.js `again`) answers with what the press already
// took: its answer while it is held (LAST_ANSWER_MS; a file as long as the
// runner holds one), "still working", or what became of it. Nothing is ever
// run or charged by asking. What was typed in a tool's form is kept the same
// way while its buyer is away signing in or paying, and put back on return.
//
// The record holds no key, no email, no answer and no input. The words for
// /privacy are printed only while the switch is on, under their own date.
import { creditsSalesEnabled } from "./credits-sales.js";
import { freeModeServer } from "./next-step-copy.js";
import { legalSwitchDate } from "./legal-switch-days.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";

export const lastAnswerOn = (env = process.env) => String(env.CREDITS_LAST_ANSWER || "").trim().toLowerCase() === "on" && creditsSalesEnabled() && !freeModeServer(env);
/** How long a run's answer can be read again: as long as the replay cache holds one. */
export const LAST_ANSWER_MS = IDEM_TTL_MS;
/** On a page's own element while the switch is on: the script keeps nothing without it. */
export const lastAnswerAttr = () => (lastAnswerOn() ? " data-run-memory" : "");

export const LAST_ANSWER_PRIVACY_DATE = "2026-12-28";
/** What the browser and the server keep of a press, as a sentence for /privacy, else "". */
export const lastAnswerPrivacySentence = (env = process.env) => (lastAnswerOn(env) ? ` <span id="last-answer">When you run a tool from one of our pages with your credits, your browser keeps the run's random id, the tool, its price and the time, so the page can show you the answer again. Our 24-hour record then names the tool too. If you leave the form to sign in or buy credits, your browser also keeps what you typed, and removes it once it is filled in again. Signing out removes both. Otherwise we stop using the run's details after 23 hours and the typed text after one hour, and they are removed when you next open a page with a Run button.</span>` : "");
/** A rendered /privacy page, dated by that sentence while it prints. */
export function withLastAnswerDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  return String(html).replace(/last updated (\d{4}-\d{2}-\d{2})\./, (m, own) => `last updated ${legalSwitchDate(own, "CREDITS_LAST_ANSWER", { on: Boolean(lastAnswerPrivacySentence(env)), textDate: LAST_ANSWER_PRIVACY_DATE, today })}.`);
}
