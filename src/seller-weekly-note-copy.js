// The weekly seller note's switch and every word of it (src/seller-weekly-note.js):
// the opt-in on the seller status page, the confirm email, the weekly email and
// the pages behind its links. DRAFT WORDING: the owner approves each line
// before SELLER_WEEKLY_NOTE is set to on anywhere.
//
// Off unless SELLER_WEEKLY_NOTE=on and everything the newsletter needs to send
// mail is set (src/newsletter-form.js newsletterNeeds: the sender, the mail
// provider, the postal address, the operator's name and contact, and the link
// secret). NEWSLETTER itself does not have to be on. Switched off, no form is
// drawn, nothing is sent and no page names the note.
import { escapeHtml as esc, headerText } from "./email-text.js";
import { newsletterNeeds } from "./newsletter-form.js";
import { OTHER_TOPIC, TOPICS, topicOfTool } from "./demand-topics.js";

export const WEEKLY_NOTE_PATH = "/marketplace/seller-weekly-note";
/** Which wording a seller agreed to; kept with the signup. Change it with the words below. */
export const WEEKLY_NOTE_CONSENT = "2026-12-29.1";
/** A topic's count is only ever given as one of these ranges, never as a number: [the least count in the range, its words]. */
export const NOTE_BANDS = Object.freeze([[100, "100 or more"], [50, "50 to 99"], [25, "25 to 49"], [10, "10 to 24"], [0, "fewer than 10"]]);
/** The range a count falls in, in words. Nothing, one and nine all read the same. */
export const noteBand = (n) => NOTE_BANDS.find(([least]) => (Number.isSafeInteger(n) && n > 0 ? n : 0) >= least)[1];
/** The most topics one listing's note covers, so a listing that names many things is not a view across topics. */
/** The most a topic's count is moved, either way, before it is put in its range. */
export const NOTE_OFFSET_MAX = 3;
export const NOTE_MAX_TOPICS = 3;

const trimmed = (v) => String(v || "").trim();
export const weeklyNoteAsked = (env = process.env) => trimmed(env.SELLER_WEEKLY_NOTE).toLowerCase() === "on";
export const weeklyNoteNeeds = (env = process.env) => newsletterNeeds(env);
export const weeklyNoteOn = (env = process.env) => weeklyNoteAsked(env) && weeklyNoteNeeds(env).length === 0;

// ---- the status page ------------------------------------------------------------
export const NOTE_FORM_TITLE = "Get these numbers by email";
export const NOTE_FORM_WHAT = "A free note about this listing, about once a week, usually on a Monday. It says how often the listing was shown and opened last week, what our router bought from it, and how many searches in up to three of its topics none of our own tools matched. It can also carry one line about our ads. It never says what anyone searched for or who searched.";
export const NOTE_FORM_FINE = "We email you a link to confirm first. Every note has a link to unsubscribe. The note stops if the listing is removed or the proof file is gone or changed.";
/** /sell, under Manage your listing, while the note is on. */
export const SELL_NOTE = "Prove you run the host on your status page, and you can ask for a free email about your listing, about once a week. We email you a link to confirm first, and every note has a link to unsubscribe.";
export const NOTE_FORM_BUTTON = "Email me the weekly note";
/** The answer a signup gets, whatever the store holds for the address. */
export const NOTE_SENT_TITLE = "Check your inbox";

export const NOTE_SENT_TEXT = "If this address can get the note, we email it a link to confirm. The note starts only after you press the button on the page the link opens. That usually takes minutes, but can take longer. Look in spam too. If no email arrives within an hour, try another address or try again later.";
export const NOTE_REFUSED = Object.freeze({
  email: "Enter a valid email address.",
  expired: "This form is too old. Enter your secret again to show your numbers, then sign up from that page.",
  off: "The weekly note is not available on this server.",
  origin: "Please sign up from the form on our site.",
  rate: "Too many tries from this network. Please try again in a few minutes.",
  unavailable: "That could not be saved just now. Please try again in a minute.",
});

// ---- the pages behind the links ---------------------------------------------------
export const NOTE_PAGES = Object.freeze({
  confirm: {
    ask: ["Confirm the weekly note", "Press the button to get a free note about your listing, about once a week, usually on a Monday.", "Confirm"],
    done: ["You are signed up", "Thank you. The first note comes after a full week has been counted, usually on a Monday. Every note has a link to unsubscribe."],
    already: ["You are already signed up", "This address is confirmed, so there is nothing more to do. Every note has a link to unsubscribe."],
  },
  unsubscribe: {
    ask: ["Stop the weekly note?", "Press the button to stop the weekly note about your listing. Your listing stays as it is.", "Unsubscribe"],
    done: ["You are unsubscribed", "We deleted this address from the weekly note for this listing. We will not send it that note again unless you sign up again. Your listing stays as it is."],
  },
  stop: {
    ask: ["Stop these emails?", "Press the button and we will not email this address about the weekly note again, even if someone enters it in the form.", "Don't email me again"],
    done: ["No more emails about the weekly note", "This address is not signed up, and we will not email it about the weekly note again."],
  },
  bad: ["That link did not work", "The link is not complete, has expired or was canceled. To sign up again, open your listing's status page and enter your secret."],
  busy: ["Please try again", "We could not save that just now. Please open the link again in a minute."],
});
/** How to stop the note when a link is damaged, said after NOTE_PAGES.bad. `contact` is the operator's contact
 *  address (OPERATOR_CONTACT_EMAIL; help@agent402.tools on the hosted service); with none, nothing is added. */
export const noteStopHelp = (contact) => (contact ? `To stop the note, use the link at the bottom of any note we sent you, or write to ${contact} and we will stop it.` : "");

// ---- topics -----------------------------------------------------------------------
const LABEL = new Map(TOPICS.map((t) => [t.id, t.label]));
const spaced = (s) => String(s || "").replace(/[-_/]+/g, " ");
/**
 * The topics a listing sits in, from its own published rows: the topic each
 * route's name and text place it in (topicOfTool, the paid report's own rule),
 * most routes first, at most NOTE_MAX_TOPICS, never "other". Ids only.
 */
export function sellerTopics(tools) {
  const n = new Map();
  for (const t of Array.isArray(tools) ? tools.slice(0, 500) : []) {
    const name = `${spaced(t?.slug)} ${t?.name || ""}`.slice(0, 300);
    const id = topicOfTool(name, `${name} ${t?.description || ""} ${(Array.isArray(t?.tags) ? t.tags : []).join(" ")}`.slice(0, 2500));
    if (id !== OTHER_TOPIC.id) n.set(id, (n.get(id) || 0) + 1);
  }
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, NOTE_MAX_TOPICS).map(([id]) => id);
}
/**
 * Searches none of our own tools matched, per topic, over the UTC days `from` to `to`:
 * `{ state: "counted", topics: [{ id, label, band }] }`, where `band` is one of
 * NOTE_BANDS' ranges in words. The count itself never leaves this function, so
 * no template, log or answer can hold it. Only the ids asked for are read, and only the count
 * of unmatched searches leaves here: never the matched ones, a total, a day or
 * a word of any search.
 */
export function topicMisses(stored, ids, { from, to }, { jitter = () => 0 } = {}) {
  // Before a count is put in its range it is moved by a small offset the caller keys per listing, topic and week
  // (NOTE_OFFSET_MAX either way, never below nothing), so a range that steps up does not prove one more search.
  const moved = (id, n) => { const o = Math.trunc(Number(jitter(id))); return Math.max(0, n + (Number.isFinite(o) ? Math.max(-NOTE_OFFSET_MAX, Math.min(NOTE_OFFSET_MAX, o)) : 0)); };
  const mine = (Array.isArray(ids) ? ids : []).filter((id) => LABEL.has(id)).slice(0, NOTE_MAX_TOPICS);
  if (!mine.length) return { state: "no-topic" };
  if (!stored) return { state: "unread" };
  // The first day counted is a part day, so a week is whole only when counting began before it.
  if (!stored.since || stored.since >= from) return { state: "partial" };
  const sum = new Map(mine.map((id) => [id, 0]));
  for (const [d, topics] of Object.entries(stored.days || {})) if (d >= from && d <= to) for (const id of mine) { const n = Object.hasOwn(topics, id) ? Number(topics[id]?.[1]) : 0; if (Number.isSafeInteger(n) && n > 0) sum.set(id, sum.get(id) + n); }
  return { state: "counted", topics: mine.map((id) => ({ id, label: LABEL.get(id), band: noteBand(moved(id, sum.get(id))) })) };
}

// ---- the emails -------------------------------------------------------------------
const day = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
const num = (n) => Number(n).toLocaleString("en-US");
const fromLine = (s) => (s?.name ? ` From ${s.name}${s.contact ? `, ${s.contact}` : ""}.` : "");
/** The listing's host alone: a path seller's path is its own words, and mail goes to an address it chose. */
export const hostOf = (seller) => { try { return new URL(String(seller)).host.toLowerCase(); } catch { return "your listing"; } };
// design-tokens: literal-start (email HTML)
const wrap = (inner) => `<div style="font-family:system-ui,-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.55;color:#111315;max-width:560px;margin:0 auto">${inner}</div>`;
const fine = (t) => `<p style="color:#626970;font-size:12px;margin-top:26px">${t}</p>`;
const fineLink = (url, words) => `<a href="${esc(url)}" style="color:#626970">${esc(words)}</a>`;
const para = (t) => `<p style="margin:0 0 14px">${t}</p>`;
const list = (items) => `<ul style="padding-left:20px;margin:0 0 14px">${items.map((x) => `<li style="margin:0 0 6px">${esc(x)}</li>`).join("")}</ul>`;
const head = (t) => `<h2 style="font-size:17px;margin:24px 0 8px">${esc(t)}</h2>`;

/** The day, sender and layout helpers, for the one other email this list sends (src/seller-first-sale-copy.js). */
export const noteDay = day, noteFrom = fromLine, noteHtml = Object.freeze({ wrap, para, fine, fineLink });

/** `also`: a sentence for something else asked for on the same form (src/seller-first-sale-copy.js), or nothing. */
export function buildNoteConfirmEmail({ seller, url, stopUrl, sender = null, also = "" }) {
  const host = hostOf(seller);
  const lead = `Someone who showed the owner proof for the listing ${host} asked us to send its free weekly note to this address. If that was you, open this link and press the button.${also ? ` ${also}` : ""} Nothing is sent until you do.`;
  const no = `Not you? Ignore this email and we will delete this address within 3 days.${fromLine(sender)}`;
  const html = wrap(`<h2 style="font-size:17px;margin:0 0 10px">Confirm the weekly note</h2>${para(esc(lead))}<p style="margin:22px 0"><a href="${esc(url)}" style="background:#0F5E43;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;display:inline-block">Confirm</a></p>${fine(`${esc(no)} ${fineLink(stopUrl, "Don't email me again")}`)}`);
  return { subject: headerText(`Confirm the weekly note for ${host}`, 120), html, text: `${lead}\n\n${url}\n\n${no}\nDon't email me again: ${stopUrl}` };
}

const times = (n) => (n === 1 ? "1 time" : `${num(n)} times`);
const FIGURE_OFF = "not counted on this server", FIGURE_UNREAD = "could not be read this week", FIGURE_PARTIAL = "counting began during this week, so there is no full number yet";
const figure = (f, say) => (f?.state === "counted" ? say(f.count) : f?.state === "off" ? FIGURE_OFF : f?.state === "partial" ? FIGURE_PARTIAL : FIGURE_UNREAD);
/**
 * One week's note. `activity` is createListingActivity().between()'s answer,
 * `misses` is topicMisses()'s. `adsUrl` is the ad guide while it is served,
 * else null and the line is left out. No price is ever written here.
 */
export function buildWeeklyNoteEmail({ seller, activity, misses, statusUrl, unsubscribeUrl, adsUrl = null, sender = null }) {
  const host = hostOf(seller);
  const lead = `Here is last week for your listing ${host}: ${day(activity.from)} to ${day(activity.to)}, UTC.`;
  const rows = [
    `Shown in answers to searches: ${figure(activity.shown, times)}`,
    `Listing page opened: ${figure(activity.opened, times)}`,
    `Bought by our router: ${figure(activity.bought, (n) => (n === 1 ? "1 call" : `${num(n)} calls`))}`,
  ];
  const topicTitle = "Searches in your topics that none of our own tools matched";
  const topicRows = misses.state === "counted" ? misses.topics.map((t) => `${t.label}: ${t.band} searches`) : [];
  const topicSays = misses.state === "counted"
    ? `Each range counts searches in the whole topic that none of our own tools matched. Searches a buyer asked us not to record are left out. This note never shows what anyone searched for or who searched. Numbers are shown as ranges and are approximate.`
    : misses.state === "no-topic" ? "We could not place your listing in one of our topics, so there is no search count this week."
      : misses.state === "partial" ? "We have not counted a full week of searches yet." : "The search counts could not be read this week.";
  const limits = "These are counts, not a forecast. Being shown or opened is not a sale. This note does not change how your listing is ranked or chosen.";
  const more = "Your status page shows the last 30 days:";
  const ads = adsUrl ? "You can also run a labeled ad for your service. Here is how:" : "";
  const why = `You get this because you asked for it on your listing's status page and confirmed this address.${fromLine(sender)}`;
  const html = wrap([
    para(esc(lead)), list(rows), head(topicTitle), topicRows.length ? list(topicRows) : "", para(esc(topicSays)), para(esc(limits)),
    para(`${esc(more)} <a href="${esc(statusUrl)}" style="color:#0F5E43">${esc(statusUrl)}</a>`),
    ads ? para(`${esc(ads)} <a href="${esc(adsUrl)}" style="color:#0F5E43">${esc(adsUrl)}</a>`) : "",
    fine(`${esc(why)} ${fineLink(unsubscribeUrl, "Unsubscribe")}`),
  ].filter(Boolean).join("\n"));
  const text = [
    lead, rows.map((r) => `- ${r}`).join("\n"), topicTitle, ...(topicRows.length ? [topicRows.map((r) => `- ${r}`).join("\n")] : []), topicSays, limits,
    `${more} ${statusUrl}`, ...(ads ? [`${ads} ${adsUrl}`] : []), `${why}\nUnsubscribe: ${unsubscribeUrl}`,
  ].join("\n\n");
  return { subject: headerText(`Your listing last week: ${host}`, 120), html, text };
}
// design-tokens: literal-end
