// The newsletter: who confirmed, and sending an issue the operator approved.
//
// Rules, each enforced here:
//   - DOUBLE OPT-IN. A signup sends one link; the address joins the list only
//     when the button on the page behind it is pressed. An unconfirmed signup
//     is deleted after PENDING_TTL_MS. Nobody is added any other way: a
//     purchase, an alert or a balance never puts an address here.
//   - ONE ANSWER. A signup is answered before the list is looked at, so neither
//     the words nor the time tell whether an address is on it.
//   - An unsubscribe deletes the record and keeps a keyed hash of the mailbox,
//     which every send checks; only a new confirmed signup removes it.
//   - AN UNSUBSCRIBE LINK NEVER GETS OLD. It names the mailbox by that keyed
//     hash and not the signup, so a link from any issue ends whatever signup
//     the address has now. Nothing is kept to recognize it, and it tells
//     neither the address nor whether it is on the list.
//   - "Don't email me again" in a confirm email is kept as the same kind of
//     hash, and no signup mails that mailbox after it.
//   - CONFIRM EMAILS ARE CAPPED for everyone together: a bucket that refills
//     through the day. A signup past the cap waits in line and gets its link
//     when a slot opens, first come, first served; one marked `late` (a
//     network's later signups of the day) goes after everyone else, and only
//     while more than half the burst is free. Its three days count from
//     the link; nothing unconfirmed is kept past SIGNUP_KEEP_MS.
//   - SWITCHED OFF, the list is deleted after LIST_KEEP_MS, and /privacy
//     describes it until then (newsletterTextServed).
//   - An issue never repeats a request from the demand board
//     (src/newsletter-requests.js).
//   - No address is ever in a link, a log line or an operator answer.
//   - AN ISSUE IS SENT ONLY ON A CODE TIED TO ITS EXACT TEXT. Changing one
//     character changes the code. While it sends, its text cannot be changed.
//   - NOBODY GETS AN ISSUE TWICE. A recipient is claimed in the store before
//     the send and marked after it; every send carries the provider's
//     idempotency key for (issue, reader), so a claim left by a restart is
//     sent again safely inside the day the provider keeps that key, and is
//     left alone (counted `unknown`) after it.
//   - Sends are paced and capped per UTC day (NEWSLETTER_DAILY_MAX), so an
//     issue leaves room in the provider's quota for receipts and sign-in codes.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { trackStoreReady, leased, leaseStillHeld } from "./state-db.js";
import { secretEqual } from "./secret-equal.js";
import { minOf } from "./spread-safe.js";
import { mailboxKey } from "./mailbox-key.js";
import { headerText, escapeHtml as esc } from "./email-text.js";
import { NEWSLETTER_PATH, NEWSLETTER_CONSENT, NEWSLETTER_SOURCES, newsletterOn, newsletterAsked, newsletterNeeds, newsletterSender, noteNewsletterRecords } from "./newsletter-form.js";
import { boardTexts, requestProblems } from "./newsletter-requests.js";

const DAY = 86_400_000;
/** Unconfirmed, an address goes this long after its last link: an hour under three days, so the timer has deleted it "within 3 days". */
export const PENDING_TTL_MS = 3 * DAY - 3_600_000;
/** ...and never later than this after the signup, link or not. */
export const SIGNUP_KEEP_MS = 14 * DAY - 3_600_000;
/** The longest a signup waits for its link, so a link sent last still has its whole three days. */
export const WAIT_MAX_MS = SIGNUP_KEEP_MS - PENDING_TTL_MS;
/** An issue that takes longer than this at the daily cap is called slow. */
export const SLOW_ISSUE_DAYS = 5;
/** A day under 30, so the list is gone "within 30 days" of the switch-off. */
export const LIST_KEEP_MS = 29 * DAY;
export const CONFIRM_GAP_MS = 10 * 60_000;
export const CONFIRM_MAX_SENDS = 3;
export const MAX_READERS = 10_000;
export const MAX_OFF = 50_000;
export const MAX_ISSUES = 200;
export const SUBJECT_MAX = 120;
export const BODY_MAX = 20_000;
/** A claim is safe to send again while the provider still holds its key (24 h), with an hour to spare. */
export const RESEND_CLAIM_MS = 23 * 60 * 60_000;
/** The part of a day's sends kept for the other list (the weekly seller note) while that list is on: half. The other
 *  half is kept for an issue. From OTHER_LIST_LATE_HOUR_UTC either list may also use what the other has left unused. */
export const OTHER_LIST_DAILY_SHARE = 0.5;
export const OTHER_LIST_LATE_HOUR_UTC = 18;
const BATCH = 10;
const EMAIL_RE = /^[^\s@<>"',;:()[\]\\]+@[^\s@.,;<>"'()[\]\\]+(?:\.[^\s@.,;<>"'()[\]\\]+)+$/;
const SUB_RE = /^nl_[A-Za-z0-9_-]{12}$/;
const BOX_RE = /^[A-Za-z0-9_-]{32}$/;
const ISSUE_RE = /^is_[A-Za-z0-9_-]{8}$/;
const TICK_LEASE = "newsletter-tick";

export function newsletterDailyMax(env = process.env) {
  const n = Number(String(env.NEWSLETTER_DAILY_MAX ?? "").trim() || 60);
  return Number.isInteger(n) && n > 0 ? n : 60;
}
/** The most confirm emails in any 24 hours, for every signup together. */
export function newsletterConfirmMax(env = process.env) {
  const n = Number(String(env.NEWSLETTER_CONFIRM_DAILY_MAX ?? "").trim() || 30);
  return Number.isInteger(n) && n > 0 ? n : 30;
}
/** A third at once, the rest spread over the day: never more than `max` in 24 hours. */
export const confirmBurst = (max) => Math.max(1, Math.ceil(max / 3));
const confirmRefillMs = (max) => (max > confirmBurst(max) ? DAY / (max - confirmBurst(max)) : DAY);
/** Places in line for a link: what ten days of slots can serve, so the last one is mailed before WAIT_MAX_MS. */
export const queueMax = (max) => Math.max(1, Math.floor((10 * DAY) / confirmRefillMs(max)));

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, buyerSafe: true });
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const own = (o, id) => (Object.hasOwn(o, id) ? o[id] : null);

// ---- an issue's text: a small, closed Markdown ---------------------------------
// Paragraphs, "## " headings, "- " lists, **bold** and [words](https://link).
// Everything else is shown as typed; every character is escaped.
const LINK_RE = /\[([^\]\n]{1,200})\]\((https:\/\/[^\s)<>"]{1,500})\)/g;
// design-tokens: literal-start (email HTML)
function inlineHtml(s) {
  let out = "", at = 0;
  const words = (t) => esc(t).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  for (const m of s.matchAll(LINK_RE)) { out += words(s.slice(at, m.index)) + `<a href="${esc(m[2])}" style="color:#0F5E43">${words(m[1])}</a>`; at = m.index + m[0].length; }
  return out + words(s.slice(at));
}
// design-tokens: literal-end
const inlineText = (s) => s.replace(LINK_RE, "$1 ($2)").replace(/\*\*([^*\n]+)\*\*/g, "$1");
export function issueBlocks(body) {
  const blocks = [];
  for (const chunk of String(body).replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    let para = [], list = [];
    const flush = () => { if (para.length) blocks.push({ t: "p", v: para.join(" ") }); if (list.length) blocks.push({ t: "ul", v: list }); para = []; list = []; };
    for (const line of chunk.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (line.startsWith("## ")) { flush(); blocks.push({ t: "h", v: line.slice(3) }); }
      else if (line.startsWith("- ")) { if (para.length) flush(); list.push(line.slice(2)); }
      else { if (list.length) flush(); para.push(line); }
    }
    flush();
  }
  return blocks;
}
// design-tokens: literal-start (email HTML)
const wrap = (inner) => `<div style="font-family:system-ui,-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.55;color:#111315;max-width:560px;margin:0 auto">${inner}</div>`;
const fine = (t) => `<p style="color:#626970;font-size:12px;margin-top:26px">${t}</p>`;
const fineLink = (url, words) => `<a href="${esc(url)}" style="color:#626970">${esc(words)}</a>`;
const fromLine = (s) => (s?.name ? ` From ${s.name}${s.contact ? `, ${s.contact}` : ""}.` : "");
export function buildIssueEmail({ subject, body, unsubscribeUrl, sender = null }) {
  const blocks = issueBlocks(body);
  const why = `You get this because you signed up for Agent402 news and confirmed this address.${fromLine(sender)}`;
  const html = wrap(blocks.map((b) => (b.t === "h" ? `<h2 style="font-size:17px;margin:24px 0 8px">${inlineHtml(b.v)}</h2>` : b.t === "ul" ? `<ul style="padding-left:20px;margin:0 0 14px">${b.v.map((x) => `<li style="margin:0 0 6px">${inlineHtml(x)}</li>`).join("")}</ul>` : `<p style="margin:0 0 14px">${inlineHtml(b.v)}</p>`)).join("\n") + fine(`${esc(why)} ${fineLink(unsubscribeUrl, "Unsubscribe")}`));
  const text = `${blocks.map((b) => (b.t === "ul" ? b.v.map((x) => `- ${inlineText(x)}`).join("\n") : inlineText(b.v))).join("\n\n")}\n\n${why}\nUnsubscribe: ${unsubscribeUrl}`;
  return { subject: headerText(subject, SUBJECT_MAX), html, text };
}
export function buildConfirmEmail({ url, stopUrl, sender = null }) {
  const lead = "Someone asked for Agent402 news at this address. If that was you, open this link and press the button. You are not on the list until you do.";
  const no = `Not you? Ignore this email and we will delete this address within 3 days.${fromLine(sender)}`;
  const html = wrap(`<h2 style="font-size:17px;margin:0 0 10px">Confirm your signup</h2><p>${esc(lead)}</p><p style="margin:22px 0"><a href="${esc(url)}" style="background:#0F5E43;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;display:inline-block">Confirm my signup</a></p>${fine(`${esc(no)} ${fineLink(stopUrl, "Don't email me again")}`)}`);
  return { subject: "Confirm your signup for Agent402 news", html, text: `${lead}\n\n${url}\n\n${no}\nDon't email me again: ${stopUrl}` };
}
// design-tokens: literal-end

/** The code that approves one exact issue: its id, subject and body, nothing else. */
export const issueCode = (issue) => createHash("sha256").update(JSON.stringify([issue.id, issue.subject, issue.body])).digest("hex").slice(0, 12);

/** A first draft from the changelog entries dated after `since` (YYYY-MM-DD). The
 *  operator edits it: the entries are written for a changelog, not for a reader. */
export function draftFromChangelog(entries, { since = "", baseUrl }) {
  const mine = entries.filter((e) => e.date > since);
  if (!mine.length) return null;
  const through = mine.map((e) => e.date).sort().at(-1);
  let body = "Here is what is new at Agent402.";
  let left = 0;
  for (const e of mine) {
    const part = `\n\n## ${e.title}\n\n${e.items.map((x) => `- ${String(x).replace(/\s+/g, " ").trim()}`).join("\n")}`;
    if (left || body.length + part.length > BODY_MAX - 300) left++; else body += part;
  }
  body += `\n\n${left ? `${left} more on` : "All changes are on"} [the changelog](${baseUrl}/changelog).`;
  return { subject: headerText(`New at Agent402: ${mine[0].title}`, SUBJECT_MAX), body, through, entries: mine.length, leftOut: left };
}

/**
 * @param {object} d
 * @param {()=>Promise<string[]|null>} d.board  the text of every demand board request still kept
 * @param {(held:boolean)=>void} d.onRecords  told when the store starts or stops holding any record
 * @param {(m:object)=>Promise<{ok:boolean,status:number|null,code:string|null}>} d.send  sendListEmail (src/email.js)
 * @param {string} d.secret  signs links and keys the mailbox hashes; without it every link is refused
 */
/** The short id of a link secret that every stored code carries (`k`). */
export const newsletterKeyId = (sec) => createHmac("sha256", sec).update("newsletter-key-id").digest("base64url").slice(0, 8);
/** A mailbox's code under one secret (`off`, `never`): a keyed hash, so it is found only with the secret that made it (scripts/erase-subject.js looks one up this way). */
export const newsletterMailboxCode = (sec, email) => createHmac("sha256", sec).update(`newsletter-mailbox:${mailboxKey(email)}`).digest("base64url").slice(0, 32);
export function createNewsletter({ dir = dataRoot(), send, secret = "", baseUrl = "https://agent402.tools", on = () => newsletterOn(), now = () => Date.now(), log = console.log, asked = () => newsletterAsked(), sender = () => newsletterSender(), board = boardTexts, onRecords = () => {}, dailyMax = () => newsletterDailyMax(), confirmMax = () => newsletterConfirmMax(), gapMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), otherListOn = () => false, previousSecret = "" } = {}) {
  // The day's cap is shared with the other list while it is on. Each list is sure of its part of the day; late in the
  // day (UTC) either may use what the other left. `day.n` counts every send, `day.other` the other list's.
  const otherShare = () => Math.floor(dailyMax() * OTHER_LIST_DAILY_SHARE);
  const lateInDay = () => new Date(now()).getUTCHours() >= OTHER_LIST_LATE_HOUR_UTC;
  const otherOn = () => { try { return otherListOn() === true; } catch { return false; } };
  /** Sends an issue may still make today. */
  const issueRoom = (day) => { const whole = dailyMax() - day.n; return !otherOn() || lateInDay() ? whole : Math.min(whole, dailyMax() - otherShare() - (day.n - (Number(day.other) || 0))); };
  const readers = createJsonDocument({ file: join(dir, "newsletter.json"), log });
  const issues = createJsonDocument({ file: join(dir, "newsletter-issues.json"), log });
  const shapeR = (j) => ({ subs: isObj(j?.subs) ? j.subs : {}, off: isObj(j?.off) ? j.off : {}, never: isObj(j?.never) ? j.never : {}, k: isObj(j?.k) ? j.k : {}, stamped: j?.stamped === true, gate: isObj(j?.gate) ? j.gate : null, asks: isObj(j?.asks) ? j.asks : null, offSince: Number.isFinite(j?.offSince) ? j.offSince : null });
  const holds = (s) => [s.subs, s.off, s.never].some((m) => Object.keys(m).length > 0);
  let held = null, asksSeen = null;
  const seen = (s) => { asksSeen = s.asks; const h = holds(s); noteNewsletterRecords(h); if (h !== held) { const was = held; held = h; if (h || was) onRecords(h); } return s; };
  const shapeI = (j) => ({ issues: isObj(j?.issues) ? j.issues : {}, day: isObj(j?.day) ? j.day : { d: "", n: 0 }, through: typeof j?.through === "string" ? j.through : "" });
  const ready = trackStoreReady(Promise.all([readers.load(null), issues.load(null)]).then(() => {}));
  const change = (doc, shape) => async (fn) => {
    const r = await doc.update((b) => { const s = shape(b); return fn(s) === SKIP_UPDATE ? SKIP_UPDATE : s; }, { fallback: null });
    if (!r.ok) { log("[newsletter] a store write failed"); throw bad("That could not be saved just now. Please try again in a minute.", 503); }
    return shape(r.body);
  };
  // Every write of the readers' store also keeps the codes' key ids in order (tidyKeys, below).
  const writeR = (fn) => change(readers, shapeR)((s) => { const r = fn(s); return tidyKeys(s, r !== SKIP_UPDATE) ? undefined : r; }).then(seen), writeI = change(issues, shapeI);
  const reading = (doc, shape) => async () => {
    await ready;
    // read() is for the database; the file store reads its file through update().
    const r = await doc.update(() => SKIP_UPDATE, { fallback: null });
    if (!r.ok) throw bad("This is unavailable just now. Please try again in a minute.", 503);
    return shape(r.body);
  };
  const readR = () => reading(readers, shapeR)().then(seen), readI = reading(issues, shapeI);

  // ---- the secret, and the one before it ------------------------------------------
  // A mailbox's code (`off`, `never`) is a keyed hash, so a changed NEWSLETTER_SECRET would no longer find the code of
  // someone who asked not to be mailed. So: every stored code carries a short id of the secret that made it (`k`);
  // with the previous secret given, a code or a link made with either is honored, and a code seen again is rewritten
  // under the current one; without it, while any stored code is another secret's, no signup is taken (keyFault).
  const prev = previousSecret && !secretEqual(previousSecret, secret) ? String(previousSecret) : "";
  const keyIdOf = newsletterKeyId;
  const KID = secret ? keyIdOf(secret) : "", PKID = prev ? keyIdOf(prev) : "";
  const signWith = (sec, id, purpose) => createHmac("sha256", sec).update(`newsletter-${purpose}:${id}`).digest("base64url").slice(0, 32);
  const sign = (id, purpose) => signWith(secret, id, purpose);
  const digestWith = newsletterMailboxCode;
  /** The mailbox's code under the current secret, then under the previous one if it is set. */
  const codesOf = (email) => (prev ? [digest(email), digestWith(prev, email)] : [digest(email)]);
  const inMap = (m, email) => codesOf(email).some((c) => Object.hasOwn(m, c));
  /**
   * Keeps `k` (code -> key id) in step with the codes. A store from before key ids is stamped once: its codes can
   * only be the secret's of that day, which is the current one on the first boot with this code. After that a code
   * is stamped when it is written, and never again, so a later change of secret cannot claim an old code as its own.
   */
  function tidyKeys(s, writing) {
    const live = new Set([...Object.keys(s.off), ...Object.keys(s.never)]);
    let changed = false;
    if (!s.stamped && KID && (live.size > 0 || writing)) { for (const c of live) if (!s.k[c]) s.k[c] = KID; s.stamped = true; changed = true; }
    for (const c of Object.keys(s.k)) if (!live.has(c)) { delete s.k[c]; changed = true; }
    return changed;
  }
  /** Stored codes that neither secret set here made: nobody can say whose they are. */
  const otherKeyCodes = (s) => (s.stamped ? [...new Set([...Object.keys(s.off), ...Object.keys(s.never)])].filter((c) => s.k[c] !== KID && !(PKID && s.k[c] === PKID)).length : 0);
  const keyFaultWords = (n) => `${n} stored do-not-email or unsubscribe code(s) were made with another secret. Set NEWSLETTER_SECRET_PREVIOUS to the value NEWSLETTER_SECRET had before it was changed`;
  /** A code of this mailbox made under the previous secret is moved under the current one. */
  function rekey(s, email) {
    if (!prev) return;
    const cur = digest(email), old = digestWith(prev, email);
    for (const m of [s.off, s.never]) if (Object.hasOwn(m, old)) { m[cur] = Math.max(Number(m[cur]) || 0, Number(m[old]) || 0); delete m[old]; s.k[cur] = KID; }
  }
  // "stop" and "unsubscribe" name the mailbox by its keyed hash, so they work after the signup itself is deleted.
  const linkOk = (id, k, purpose) => Boolean(secret) && typeof id === "string" && (purpose === "confirm" ? SUB_RE : BOX_RE).test(id) && typeof k === "string" && (secretEqual(sign(id, purpose), k) || (Boolean(prev) && secretEqual(signWith(prev, id, purpose), k)));
  const link = (id, purpose) => `${baseUrl}${NEWSLETTER_PATH}/${purpose}?id=${id}&k=${sign(id, purpose)}`;
  const digest = (email) => digestWith(secret, email);
  const unsubscribeLink = (email) => link(digest(email), "unsubscribe");
  const enabled = () => on() && Boolean(secret) && typeof send === "function";

  const work = new Set();
  const track = (p) => { work.add(p); p.finally(() => work.delete(p)); };
  const expired = (s, t) => s.status === "pending" && (s.confirmSentAt ? t > Math.min(s.confirmSentAt + PENDING_TTL_MS, s.createdAt + SIGNUP_KEEP_MS) : t > s.createdAt + WAIT_MAX_MS);
  const inLine = (x) => x.status === "pending" && Number.isFinite(x.want);
  const dropExpired = (s, t) => { let n = 0; for (const [id, x] of Object.entries(s.subs)) if (expired(x, t)) { delete s.subs[id]; n++; } return n; };

  /** Checks the address, then answers; the list is read and mail sent afterwards. `heldBack`: only the answer. */
  async function signup({ email, source = "", late = false, heldBack = false } = {}) {
    if (!enabled()) throw bad("The newsletter is not available on this server.", 503);
    const em = String(email ?? "").trim().toLowerCase();
    if (em.length > 254 || !EMAIL_RE.test(em) || /[\u0000-\u0020\u007f]/.test(em)) throw bad("Enter a valid email address.");
    await ready;
    const s = { asks: asksSeen }, queued = !ask(s, now());
    asksSeen = s.asks;
    // A later signup waits while no more than half the burst is free (slot).
    const waits = queued || s.asks.n < Math.floor(confirmBurst(confirmMax()) / 2);
    if (!heldBack) track(process_(em, NEWSLETTER_SOURCES.includes(source) ? source : "page", late === true).catch((e) => log(`[newsletter] a signup was not finished: ${e?.statusCode === 503 ? "store unavailable" : "error"}`)));
    return { ok: true, queued, waits };
  }
  /** Counts one signup against a copy of the confirm cap that every signup
   *  takes from, whatever its address: a reader, a blocked mailbox and a new
   *  one alike. So it is empty whenever links are waiting for a slot, and the
   *  answer it changes says nothing about an address. False when none was left. */
  function ask(s, t) {
    const max = confirmMax(), burst = confirmBurst(max), every = confirmRefillMs(max), g = s.asks || { n: burst, at: t };
    const got = Math.max(0, Math.floor((t - g.at) / every)), n = Math.min(burst, g.n + got);
    s.asks = { n: Math.max(-queueMax(max), n - 1), at: n >= burst ? t : g.at + got * every };
    return n >= 1;
  }
  let fullSaidAt = -Infinity, faultSaidAt = -Infinity;
  /** Puts a signup in line for a link, then sends what the cap allows now. */
  async function process_(em, source, late) {
    const box = mailboxKey(em), t = now(), fresh = `nl_${randomBytes(9).toString("base64url")}`, code = digest(em);
    let full = "", fault = 0;
    await writeR((s) => {
      full = ""; fault = 0;
      ask(s, t);
      dropExpired(s, t);
      // Codes another secret made cannot be checked against this address: nobody new is taken until they can be.
      fault = otherKeyCodes(s);
      if (fault) return undefined;
      rekey(s, em);
      if (Object.hasOwn(s.never, code)) return undefined;
      const mine = Object.values(s.subs).find((x) => mailboxKey(x.email) === box);
      if (mine) {
        if (mine.status !== "pending" || inLine(mine) || mine.confirmSends >= CONFIRM_MAX_SENDS || t - (mine.confirmSentAt || 0) < CONFIRM_GAP_MS) return undefined;
        mine.want = t;
        return undefined;
      }
      const all = Object.values(s.subs), places = queueMax(confirmMax());
      if (all.filter((x) => x.status === "active").length >= MAX_READERS) full = `the list is full (${MAX_READERS})`;
      else if (all.filter(inLine).length >= places) full = `the line for a link is full (${places})`;
      else if (late && all.filter((x) => inLine(x) && x.late).length >= places / 2) full = "later signups fill their half of the line";
      if (full) return undefined;
      s.subs[fresh] = { id: fresh, email: em, status: "pending", source, consent: NEWSLETTER_CONSENT, createdAt: t, confirmSends: 0, want: t, ...(late ? { late: true } : {}) };
      return undefined;
    });
    if (fault) { if (t - faultSaidAt >= 3_600_000) { faultSaidAt = t; log(`[newsletter] signups are not taken: ${keyFaultWords(fault)}.`); } return; }
    // One line an hour, so a flood does not fill the log.
    if (full && t - fullSaidAt >= 3_600_000) { fullSaidAt = t; log(`[newsletter] a signup was not taken: ${full}`); }
    await drain();
  }
  /** Takes one slot of the confirm cap, whoever it is for; false while none is left. A late signup leaves half the burst for the others. */
  function slot(s, t, late) {
    const max = confirmMax(), burst = confirmBurst(max), every = confirmRefillMs(max), g = s.gate || { n: burst, at: t };
    const got = Math.max(0, Math.floor((t - g.at) / every)), n = Math.min(burst, g.n + got);
    if (n < 1 + (late ? Math.floor(burst / 2) : 0)) return false;
    s.gate = { n: n - 1, at: n >= burst ? t : g.at + got * every };
    return true;
  }
  let lineUp = Promise.resolve();
  const drain = () => { const p = lineUp.then(drainLine); lineUp = p.catch(() => {}); return p; };
  async function drainLine() {
    while (enabled()) {
      const t = now();
      let x = null;
      // The claim is written before the send, so two servers never send two
      // links. One a restart left is sent again under the same key.
      await writeR((s) => {
        x = null;
        const skip = dropExpired(s, t) ? undefined : SKIP_UPDATE;
        // Late signups last, first links before repeats, then first come, first served.
        const next = Object.values(s.subs).filter((y) => inLine(y) && !(y.hold > t) && !(t - y.claim <= CONFIRM_GAP_MS)).sort((a, b) => Number(a.late === true) - Number(b.late === true) || Math.min(a.confirmSends, 1) - Math.min(b.confirmSends, 1) || a.want - b.want)[0];
        if (!next || !slot(s, t, next.late === true)) return skip;
        next.claim = t; x = { ...next };
        return undefined;
      });
      if (!x) return;
      const stopUrl = link(digest(x.email), "stop");
      const r = await send({ to: x.email, ...buildConfirmEmail({ url: link(x.id, "confirm"), stopUrl, sender: sender() }), replyTo: sender().contact, headers: { "List-Unsubscribe": `<${stopUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }, idempotencyKey: `nlc-${x.id}-${x.confirmSends + 1}` });
      const sent = r.ok || (r.status === 409 && r.code === "invalid_idempotent_request");
      // Never taken by the provider (its limit, or our key): the slot goes back.
      const untaken = [401, 403, 429].includes(r.status);
      const later = !sent && (untaken || r.status === null || r.status >= 500 || r.status === 408 || r.status === 409);
      await writeR((s) => {
        if (untaken && s.gate) s.gate.n = Math.min(confirmBurst(confirmMax()), s.gate.n + 1);
        const y = own(s.subs, x.id);
        if (y?.status === "pending") {
          delete y.claim;
          if (later) y.hold = now() + CONFIRM_GAP_MS;
          else { y.confirmSends++; y.confirmSentAt = now(); delete y.want; delete y.hold; }
        }
        return undefined;
      });
      if (sent) continue;
      log(`[newsletter] a confirm email was refused (HTTP ${r.status ?? "none"}${r.code ? ` ${r.code}` : ""})${later ? "; it stays in line" : ""}`);
      if (later) return;
    }
  }

  const trim = (m) => { for (const [d] of Object.entries(m).sort((a, b) => a[1] - b[1]).slice(0, Math.max(0, Object.keys(m).length - MAX_OFF))) delete m[d]; };
  async function confirm(id, k) {
    if (!linkOk(id, k, "confirm")) return { ok: false, reason: "invalid" };
    await ready;
    const t = now();
    let ok = false;
    try {
      await writeR((s) => {
        const x = own(s.subs, id);
        ok = Boolean(x) && !expired(x, t);
        if (!ok || x.status === "active") return SKIP_UPDATE;
        x.status = "active"; x.confirmedAt = t; for (const k of ["confirmSends", "confirmSentAt", "want", "hold", "claim", "late"]) delete x[k];
        for (const c of codesOf(x.email)) delete s.off[c];
        return undefined;
      });
    } catch { return { ok: false, reason: "unavailable" }; }
    return ok ? { ok: true } : { ok: false, reason: "invalid" };
  }
  /** What the page behind a confirm link says before the button: "open", "done" (already pressed) or "gone" (used and left, or expired). Only the link's holder gets past linkOk. */
  async function confirmState(id, k) {
    if (!linkOk(id, k, "confirm")) return "gone";
    try { const x = own((await readR()).subs, id); return !x || expired(x, now()) ? "gone" : x.status === "active" ? "done" : "open"; }
    catch { return "open"; } // the button answers for itself
  }
  /** Ends every signup the mailbox has, confirmed or not, whether or not the newsletter is on. With none it is ok too, and nothing is written. */
  async function unsubscribe(code, k) {
    if (!linkOk(code, k, "unsubscribe")) return { ok: false, reason: "invalid" };
    await ready;
    const t = now();
    try {
      await writeR((s) => {
        const mine = Object.values(s.subs).filter((x) => codesOf(x.email).includes(code));
        if (!mine.length) return SKIP_UPDATE;
        for (const x of mine) delete s.subs[x.id];
        // Written under the current secret, whichever one signed the link.
        rekey(s, mine[0].email);
        const cur = digest(mine[0].email);
        s.off[cur] = t; s.k[cur] = KID;
        trim(s.off);
        return undefined;
      });
    } catch { return { ok: false, reason: "unavailable" }; }
    return { ok: true };
  }
  /** "Don't email me again", from a confirm email: the mailbox leaves the list and no signup mails it again. */
  async function stopMail(code, k) {
    if (!linkOk(code, k, "stop")) return { ok: false, reason: "invalid" };
    await ready;
    const t = now();
    try {
      await writeR((s) => {
        const mine = Object.values(s.subs).filter((x) => codesOf(x.email).includes(code));
        if (!mine.length && Object.hasOwn(s.never, code)) return SKIP_UPDATE;
        for (const x of mine) delete s.subs[x.id];
        // With the address at hand the code is written under the current secret. With none, it is the link's own
        // code, and it keeps the id of the secret that signed the link.
        if (mine.length) rekey(s, mine[0].email);
        const cur = mine.length ? digest(mine[0].email) : code;
        delete s.off[code]; delete s.off[cur]; s.never[cur] = t; s.k[cur] = mine.length || secretEqual(sign(code, "stop"), k) ? KID : PKID; trim(s.never);
        return undefined;
      });
    } catch { return { ok: false, reason: "unavailable" }; }
    return { ok: true };
  }

  /** Lifts a "Don't email me again", for a person who asked us in writing. They sign up again themselves; nobody is added here. */
  async function liftStop(email) {
    const em = String(email ?? "").trim().toLowerCase();
    if (em.length > 254 || !EMAIL_RE.test(em)) throw bad(`"email" must be one email address.`);
    if (!secret) throw bad("The newsletter is not set up on this server yet.", 409);
    await ready;
    let lifted = false;
    await writeR((s) => { lifted = inMap(s.never, em); if (!lifted) return SKIP_UPDATE; for (const c of codesOf(em)) delete s.never[c]; return undefined; });
    if (lifted) log("[newsletter] the operator lifted one do-not-email block");
    return { ok: true, lifted };
  }

  // ---- issues (operator only) ---------------------------------------------------
  const checkText = (subject, body) => {
    const s = String(subject ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim(), b = String(body ?? "").replace(/\r\n?/g, "\n").trim();
    if (!s || s.length > SUBJECT_MAX) throw bad(`"subject" is required, at most ${SUBJECT_MAX} characters.`);
    if (!b || b.length > BODY_MAX) throw bad(`"body" is required, at most ${BODY_MAX} characters.`);
    return { subject: s, body: b };
  };
  const audience = (s, before = Infinity) => Object.values(s.subs).filter((x) => x.status === "active" && x.confirmedAt <= before && !inMap(s.off, x.email) && !inMap(s.never, x.email));
  const tally = (x) => { const c = { ...(x.counts || { sent: 0, refused: 0, unknown: 0 }), waiting: 0 }; for (const v of Object.values(x.to || {})) { if (v === "s") c.sent++; else if (v === "x") c.refused++; else if (v === "u") c.unknown++; else c.waiting++; } return c; };
  const view = (x) => ({ id: x.id, subject: x.subject, status: x.status, code: issueCode(x), createdAt: x.createdAt, updatedAt: x.updatedAt, startedAt: x.startedAt || null, finishedAt: x.finishedAt || null, changelogThrough: x.through || null, ...tally(x) });
  const need = (s, id) => { const x = typeof id === "string" && ISSUE_RE.test(id) ? own(s.issues, id) : null; if (!x) throw bad("No issue with that id.", 404); return x; };
  /** The mutator's own refusal, thrown out of the store's update as itself. */
  const edit = async (fn) => {
    let refused = null;
    await ready;
    const s = await writeI((st) => { refused = null; try { return fn(st); } catch (e) { if (!e?.statusCode) throw e; refused = e; return SKIP_UPDATE; } });
    if (refused) throw refused;
    return s;
  };
  async function saveDraft({ id = null, subject, body, through = null }) {
    const text = checkText(subject, body);
    const t = now(), nid = `is_${randomBytes(6).toString("base64url")}`;
    const s = await edit((st) => {
      if (id) {
        const x = need(st, id);
        if (x.status !== "draft") throw bad("This issue is sending or sent; its text cannot change.", 409);
        Object.assign(x, text, { updatedAt: t });
        return undefined;
      }
      const all = Object.values(st.issues);
      if (all.length >= MAX_ISSUES) { const old = all.filter((x) => x.status === "sent").sort((a, b) => a.createdAt - b.createdAt)[0]; if (!old) throw bad("Too many drafts. Delete one first.", 409); delete st.issues[old.id]; }
      st.issues[nid] = { id: nid, ...text, status: "draft", createdAt: t, updatedAt: t, ...(through ? { through } : {}) };
      return undefined;
    });
    return view(s.issues[id || nid]);
  }
  async function draftFrom(entries) {
    const s = await readI();
    const since = s.through || new Date(now() - 7 * DAY).toISOString().slice(0, 10);
    const d = draftFromChangelog(entries, { since, baseUrl });
    if (!d) return { ok: false, since, message: "Nothing new in the changelog since the last issue." };
    return { ok: true, since, entries: d.entries, leftOut: d.leftOut, issue: await saveDraft(d) };
  }
  async function deleteDraft(id) { await edit((st) => { if (need(st, id).status !== "draft") throw bad("Only a draft can be deleted.", 409); delete st.issues[id]; return undefined; }); return { ok: true }; }
  const render = (x, unsubscribeUrl) => buildIssueEmail({ subject: x.subject, body: x.body, unsubscribeUrl, sender: sender() });
  /** What stops this text from going out: a request copied from the demand board. */
  const problemsOf = async (x) => requestProblems(x, await board());
  /** Days one issue takes for `n` readers at the daily cap, with a warning when that is slow. */
  const pace = (n) => { const issueDays = Math.ceil(n / dailyMax()); return { issueDays, warnings: issueDays > SLOW_ISSUE_DAYS ? [`One issue takes ${issueDays} days to reach ${n} readers at ${dailyMax()} emails a day. Raise NEWSLETTER_DAILY_MAX once the mail plan allows more.`] : [] }; };
  async function preview(id) {
    const [st, rs] = [await readI(), await readR()];
    const x = need(st, id), mail = render(x, `${baseUrl}${NEWSLETTER_PATH}`);
    const n = audience(rs).length;
    return { ...view(x), body: x.body, readers: n, problems: x.status === "sent" ? [] : await problemsOf(x), ...pace(n), html: mail.html, text: mail.text };
  }
  /** One copy to one address the operator names; its unsubscribe link goes to the signup page. */
  async function sendTest(id, to) {
    if (!enabled()) throw bad("The newsletter is not on.", 409);
    const em = String(to ?? "").trim();
    if (em.length > 254 || !EMAIL_RE.test(em)) throw bad(`"to" must be one email address.`);
    const x = need(await readI(), id), mail = render(x, `${baseUrl}${NEWSLETTER_PATH}`);
    const r = await send({ to: em, ...mail, replyTo: sender().contact, subject: headerText(`[Test] ${mail.subject}`, SUBJECT_MAX + 7) });
    return { ok: r.ok, status: r.status, code: issueCode(x) };
  }
  /** Starts (or resumes) an issue. `code` must be the preview's code for the text as stored. */
  async function approve(id, code) {
    if (!enabled()) throw bad("The newsletter is not on.", 409);
    const readersNow = audience(await readR()).length;
    const t = now(), asRead = need(await readI(), id), problems = asRead.status === "sent" ? [] : await problemsOf(asRead);
    const s = await edit((st) => {
      const x = need(st, id);
      if (typeof code !== "string" || !secretEqual(issueCode(x), code)) throw bad("That code does not match this issue's text. Preview it again and use its code.", 409);
      if (x.status === "sent") throw bad("This issue was already sent.", 409);
      if (x.status === "sending") return SKIP_UPDATE;
      if (problems.length) throw bad(problems.join(" "), 409);
      if (Object.values(st.issues).some((o) => o.status === "sending")) throw bad("Another issue is still sending.", 409);
      if (!x.startedAt) { if (!readersNow) throw bad("Nobody has confirmed yet.", 409); x.startedAt = t; x.to = {}; }
      x.status = "sending";
      return undefined;
    });
    track(tick().catch(() => {}));
    return { ...view(s.issues[id]), readers: readersNow };
  }
  async function pause(id) { const s = await edit((st) => { const x = need(st, id); if (x.status !== "sending") throw bad("This issue is not sending.", 409); x.status = "paused"; return undefined; }); return view(s.issues[id]); }

  const utcDay = () => new Date(now()).toISOString().slice(0, 10);
  /** Off: remember since when, and delete every record LIST_KEEP_MS later. On again: forget it. */
  async function endList(s0, t) {
    if (asked() ? s0.offSince === null : !holds(s0) || (s0.offSince !== null && t - s0.offSince < LIST_KEEP_MS)) return;
    let ended = false;
    await writeR((s) => {
      ended = false;
      if (asked()) { s.offSince = null; return undefined; }
      if (s.offSince === null) { s.offSince = t; return undefined; }
      if (t - s.offSince < LIST_KEEP_MS) return SKIP_UPDATE;
      s.subs = {}; s.off = {}; s.never = {}; s.gate = null; s.asks = null; s.offSince = null; ended = true;
      return undefined;
    });
    if (ended) log("[newsletter] switched off: the list was deleted");
  }
  const finish = (st, x, t) => {
    const c = tally(x); delete c.waiting;
    x.status = "sent"; x.finishedAt = t; x.counts = c; delete x.to;
    if (x.through && x.through > st.through) st.through = x.through;
  };
  let ticking = false;
  async function tickOnce() {
    if (ticking) return { skipped: "busy" };
    ticking = true;
    const out = { sent: 0, stopped: null };
    try {
      await ready;
      const t0 = now();
      const r0 = await readR();
      if (Object.values(r0.subs).some((x) => expired(x, t0))) await writeR((s) => (dropExpired(s, t0) ? undefined : SKIP_UPDATE));
      await endList(r0, t0);
      if (!enabled()) return { ...out, stopped: "off" };
      await drain();
      const tried = new Set();
      for (;;) {
        if (!leaseStillHeld(TICK_LEASE)) { out.stopped = "lease"; break; }
        const rs = await readR();
        let batch = [], prior = new Set(), issue = null, done = false, capped = false;
        await writeI((st) => {
          batch = []; prior = new Set(); issue = null; done = false; capped = false;
          const x = Object.values(st.issues).find((o) => o.status === "sending");
          if (!x) return SKIP_UPDATE;
          const t = now(), d = utcDay();
          let touched = false;
          // A claim too old to repeat safely is left alone and counted.
          for (const [rid, v] of Object.entries(x.to)) if (typeof v === "number" && t - v > RESEND_CLAIM_MS) { x.to[rid] = "u"; touched = true; }
          const aud = audience(rs, x.startedAt);
          const inList = new Set(aud.map((a) => a.id));
          // A reader who left while claimed gets nothing more.
          for (const [rid, v] of Object.entries(x.to)) if (typeof v === "number" && !inList.has(rid)) { x.to[rid] = "u"; touched = true; }
          const open = aud.filter((a) => { const v = own(x.to, a.id); return v === null || typeof v === "number"; });
          if (!open.length) {
            finish(st, x, t);
            done = true; issue = { ...x };
            return undefined;
          }
          if (st.day.d !== d) st.day = { d, n: 0 };
          const room = issueRoom(st.day);
          const next = open.filter((a) => !tried.has(a.id));
          if (room <= 0 || !next.length) { capped = room <= 0; return touched ? undefined : SKIP_UPDATE; }
          batch = next.slice(0, Math.min(BATCH, room)).map((a) => ({ id: a.id, email: a.email }));
          // The first claim's time is kept: the provider's key dates from it.
          for (const b of batch) if (typeof x.to[b.id] === "number") prior.add(b.id); else x.to[b.id] = t;
          st.day.n += batch.length;
          issue = { id: x.id, subject: x.subject, body: x.body };
          return undefined;
        });
        if (done) { log(`[newsletter] issue ${issue.id} finished: ${JSON.stringify(issue.counts)}`); continue; }
        if (!batch.length) { out.stopped = capped ? "daily-cap" : issue ? null : "idle"; break; }
        const code = issueCode(issue), marks = {}, giveBack = [];
        let halt = null;
        // Read again after the claim: an unsubscribe that landed meanwhile counts.
        const still = new Set(audience(await readR()).map((a) => a.id));
        for (const b of batch) {
          tried.add(b.id);
          if (halt) { giveBack.push(b.id); continue; }
          if (!still.has(b.id)) { marks[b.id] = "u"; continue; }
          if (!leaseStillHeld(TICK_LEASE)) { halt = "lease"; giveBack.push(b.id); continue; }
          const unsub = unsubscribeLink(b.email);
          const r = await send({ to: b.email, ...render(issue, unsub), replyTo: sender().contact, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }, idempotencyKey: `nl-${issue.id}-${code}-${b.id}` });
          if (r.ok || (r.status === 409 && r.code === "invalid_idempotent_request")) { marks[b.id] = "s"; out.sent++; }
          else if (r.status === 429) { halt = "provider-limit"; giveBack.push(b.id); }
          else if (r.status === 401 || r.status === 403) { halt = "provider-refused"; giveBack.push(b.id); }
          else if (r.status !== null && r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 409) marks[b.id] = "x";
          // No answer, or a 5xx: the claim stays, and a later tick repeats it under the same key.
          if (!halt) await sleep(gapMs);
        }
        await writeI((st) => {
          const x = own(st.issues, issue.id);
          if (!x?.to) return SKIP_UPDATE;
          Object.assign(x.to, marks);
          // Refused before the provider took it: not claimed, and not counted
          // today. A claim an earlier run left may have gone out, so it stays.
          for (const rid of giveBack) if (!prior.has(rid)) delete x.to[rid];
          st.day.n = Math.max(0, st.day.n - giveBack.length);
          return undefined;
        });
        if (halt) { out.stopped = halt; log(`[newsletter] sending stopped: ${halt} (${giveBack.length} waiting); it goes on at a later tick`); break; }
      }
      if (out.sent) log(`[newsletter] sent ${out.sent}${out.stopped ? `, stopped: ${out.stopped}` : ""}`);
      return out;
    } finally { ticking = false; }
  }
  const tick = leased(TICK_LEASE, { ttlMs: 900_000, log }, tickOnce);

  async function stats() {
    const [rs, st] = [await readR(), await readI()];
    const by = { pending: 0, active: 0 }, bySource = {};
    for (const x of Object.values(rs.subs)) { by[x.status] = (by[x.status] || 0) + 1; if (x.status === "active") bySource[x.source] = (bySource[x.source] || 0) + 1; }
    const max = confirmMax(), line = Object.values(rs.subs).filter(inLine), places = queueMax(max), speed = pace(by.active), warnings = [...speed.warnings];
    const confirmLine = { waiting: line.length, places, oldestDays: line.length ? Math.round((now() - minOf(line.map((x) => x.want))) / DAY * 10) / 10 : 0, daysToClear: Math.round(line.length * confirmRefillMs(max) / DAY * 10) / 10 };
    if (line.length >= places * 0.8) warnings.push(`${line.length} of ${places} places in line for a confirm link are taken; past that a signup is not kept. Raise NEWSLETTER_CONFIRM_DAILY_MAX once the mail plan allows more.`);
    // Codes still under the previous secret: it is needed until none is left, and the count says how many.
    const otherKey = otherKeyCodes(rs), previousKey = PKID && rs.stamped ? [...new Set([...Object.keys(rs.off), ...Object.keys(rs.never)])].filter((c) => rs.k[c] === PKID).length : 0;
    if (otherKey) warnings.push(`Signups are not taken: ${keyFaultWords(otherKey)}, and keep it set while suppressionKeys.previousKey is above 0.`);
    if (previousKey) warnings.push(`Previous secret still needed: ${previousKey} code(s). Keep NEWSLETTER_SECRET_PREVIOUS set until this count reads 0.`);
    return { enabled: enabled(), ...by, issueDays: speed.issueDays, confirmLine, warnings, suppressionKeys: { ok: otherKey === 0, otherKey, previousKey, ...(otherKey ? { missing: "NEWSLETTER_SECRET_PREVIOUS" } : {}) }, unsubscribed: Object.keys(rs.off).length, doNotEmail: Object.keys(rs.never).length, missingSettings: newsletterNeeds(), deletesListAt: rs.offSince ? new Date(rs.offSince + LIST_KEEP_MS).toISOString() : null, confirmDailyMax: confirmMax(), activeBySource: bySource, dailyMax: dailyMax(), sentToday: st.day.d === utcDay() ? st.day.n : 0, changelogThrough: st.through || null, issues: Object.values(st.issues).sort((a, b) => b.createdAt - a.createdAt).map(view) };
  }

  // ---- the caps, for the other list this server mails (src/seller-weekly-note.js) ---
  // One cap for confirm emails and one for a day's list mail, whoever sends: a
  // weekly seller note takes its places from the same counts an issue does, so
  // the two together never pass NEWSLETTER_CONFIRM_DAILY_MAX or NEWSLETTER_DAILY_MAX.
  // They count whether or not the newsletter itself is on.
  const sharedCaps = {
    /** One place of the confirm cap; false while none is left. */
    async takeConfirm() { await ready; let got = false; await writeR((s) => { got = slot(s, now(), false); return got ? undefined : SKIP_UPDATE; }); return got; },
    /** Gives back a place the provider never took. */
    async returnConfirm() { await ready; await writeR((s) => { if (!s.gate) return SKIP_UPDATE; s.gate.n = Math.min(confirmBurst(confirmMax()), s.gate.n + 1); return undefined; }); },
    /** One send of today's cap for the other list; false once the day is full, or, until late in the day, once that
     *  list has had its share (OTHER_LIST_DAILY_SHARE). Late in the day it may use what an issue left unused. */
    async takeDaily() { await ready; let got = false; await writeI((st) => { const d = utcDay(); if (st.day.d !== d) st.day = { d, n: 0 }; const mine = Number(st.day.other) || 0; got = st.day.n < dailyMax() && (lateInDay() || mine < otherShare()); if (!got) return SKIP_UPDATE; st.day.n++; st.day.other = mine + 1; return undefined; }); return got; },
    async returnDaily() { await ready; await writeI((st) => { if (st.day.d !== utcDay() || st.day.n < 1 || !(st.day.other >= 1)) return SKIP_UPDATE; st.day.n--; st.day.other--; return undefined; }); },
  };

  let timer = null;
  function start({ intervalMs = 10 * 60_000, firstMs = 60_000 } = {}) {
    if (timer) return;
    // Every server reads the store, so each one's /privacy knows what is held; one of them sends.
    const run = () => { readR().then(() => tick()).catch((e) => log(`[newsletter] tick failed: ${e?.statusCode === 503 ? "store unavailable" : String(e?.name || "error")}`)); };
    timer = setInterval(run, intervalMs); timer.unref?.();
    // The first boot with key ids stamps the codes a store already holds (tidyKeys), whether or not anyone signs up.
    readR().then((s) => (!s.stamped && holds(s) ? writeR(() => SKIP_UPDATE) : null)).catch(() => {});
    setTimeout(run, firstMs).unref?.();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }
  return { signup, confirm, confirmState, unsubscribe, stopMail, liftStop, linkOk, link, unsubscribeLink, enabled, saveDraft, draftFrom, deleteDraft, preview, sendTest, approve, pause, tick, stats, start, stop, sharedCaps, idle: async () => { while (work.size) await Promise.allSettled([...work]); } };
}
