// The weekly seller note: a free email, once a week, to a listed seller that
// asked for it, about its own listing. Off unless SELLER_WEEKLY_NOTE=on and the
// mail settings are complete (src/seller-weekly-note-copy.js weeklyNoteOn).
//
// Rules, each enforced here:
//   - OWNER ONLY. The form is drawn only in the answer to the seller's own
//     owner proof (src/seller-owner-proof.js), and carries a signed, short-lived
//     token that names the seller and the digest it proved with. A signup
//     without that token is refused, so nobody opts a listing in from outside.
//   - DOUBLE OPT-IN. A signup sends one link; the note starts only when the
//     button on the page behind it is pressed. An unconfirmed signup is
//     deleted within 3 days of its link.
//   - ONE ADDRESS A LISTING. A newly confirmed address replaces the one before.
//   - WHAT A NOTE HOLDS: the seller's own shown, opened and bought counts for
//     the last whole week (src/listing-activity.js between()), and, for the
//     topics its own listing sits in (at most NOTE_MAX_TOPICS), how many
//     searches none of our own tools matched: a range per topic, never a number
//     (topicMisses). Never a search's words, a caller, a wallet, a key, an
//     address or a day; never another topic; never a matched count or a total.
//     This module is handed counts and holds no way to read a search or a buyer.
//   - IT STOPS when the listing is gone or the origin no longer serves the
//     digest: checked before every note, read from the origin itself. A week
//     that fails the check for CHECK_GIVE_UP_MS sends nothing; MAX_MISSES such
//     weeks in a row and the address is deleted.
//   - UNSUBSCRIBE deletes the record at once. The link names the signup and is
//     answered the same whether or not it still exists. A send reads the store
//     again just before it goes, so an unsubscribe that landed meanwhile counts.
//   - "Don't email me again" in a confirm email keeps a keyed hash of the
//     mailbox, and no later signup mails it.
//   - THE NEWSLETTER'S CAPS. A confirm email takes a place of the newsletter's
//     confirm cap and a note takes one of its daily sends (`caps`,
//     createNewsletter().sharedCaps), so both lists together stay under them.
//   - ONE NOTE A WEEK. A send is claimed in the store first and carries the
//     provider's idempotency key for (signup, week); a claim left by a restart
//     is sent again only inside the day the provider keeps that key.
//   - ONE OTHER EMAIL. A box on the same form asks for one email at the first
//     purchase (src/seller-first-sale.js, its own switch). The choice sits on
//     the signup's record (`firstSale`), so the same link ends both.
//   - SWITCHED OFF, nothing is sent and every address is deleted after
//     LIST_KEEP_MS.
//   - DISPLAY ONLY. Nothing here is read by a ranking, the router or a listing
//     (scripts/test-seller-weekly-note.js holds those modules to never importing it).
//   - No address is ever in a link, a log line or an operator answer.
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { trackStoreReady, leased, leaseStillHeld } from "./state-db.js";
import { secretEqual } from "./secret-equal.js";
import { maxOf } from "./spread-safe.js";
import { weeklyNoteMailboxCode, weeklyNoteKeyId } from "./seller-weekly-note-code.js";
import { newsletterSender } from "./newsletter-form.js";
import { PENDING_TTL_MS, WAIT_MAX_MS, CONFIRM_GAP_MS, LIST_KEEP_MS, RESEND_CLAIM_MS } from "./newsletter.js";
import { createFirstSalePass, firstSaleCounts } from "./seller-first-sale.js";
import { FIRST_SALE_CONSENT, FIRST_SALE_CONFIRM, firstSaleMailOn } from "./seller-first-sale-copy.js";
import { WEEKLY_NOTE_PATH, WEEKLY_NOTE_CONSENT, weeklyNoteOn, weeklyNoteAsked, buildNoteConfirmEmail, buildWeeklyNoteEmail, topicMisses, NOTE_OFFSET_MAX } from "./seller-weekly-note-copy.js";

const DAY = 86_400_000;
/** The form on the proven page is good for this long. */
export const FORM_TTL_MS = 30 * 60_000;
/** Confirm emails one listing may start in a UTC day. */
export const SELLER_CONFIRMS_PER_DAY = 3;
/** Confirm emails one mailbox may be sent, from every listing together: in any 24 hours, and in any 30 days. Counted
 *  under a keyed code of the mailbox, which is deleted, with its times, MAILBOX_WINDOW_MS after the last confirm email counted for it. */
export const MAILBOX_CONFIRMS_PER_DAY = 2, MAILBOX_CONFIRMS_30_DAYS = 6, MAILBOX_WINDOW_MS = 30 * 86_400_000;
/** A run stops, deleting nobody, once this many sends were refused the same way and they are more than this share of its sends. */
export const REJECT_STOP_MIN = 3, REJECT_SHARE_MAX = 0.2;
/** An address gets a strike for a week in which the provider refused it while at least OTHERS_ACCEPTED_MIN of the
 *  week's other sends were accepted; at STRIKES_TO_DELETE strikes with no accepted send between them it is deleted,
 *  at most max(1, DELETE_SHARE_WEEK of the list) a week. The one sign we have that the fault is the address. */
export const STRIKES_TO_DELETE = 4, OTHERS_ACCEPTED_MIN = 0.8, DELETE_SHARE_WEEK = 0.05;
export const MAX_SUBS = 5000;
export const MAX_NEVER = 50_000;
/** Notes go out from this hour on a Monday, UTC. */
export const SEND_HOUR_UTC = 14;
/** A week whose listing or proof check keeps failing is given up after this long, and read again no sooner than CHECK_GAP_MS. */
export const CHECK_GIVE_UP_MS = DAY, CHECK_GAP_MS = 6 * 3_600_000;
/** Weeks in a row without a listing or a proof before the address is deleted. */
export const MAX_MISSES = 4;
const EMAIL_RE = /^[^\s@<>"',;:()[\]\\]+@[^\s@.,;<>"'()[\]\\]+(?:\.[^\s@.,;<>"'()[\]\\]+)+$/;
const SUB_RE = /^sn_[A-Za-z0-9_-]{12}$/;
const BOX_RE = /^[A-Za-z0-9_-]{32}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const TICK_LEASE = "seller-weekly-note-tick";

const bad = (reason, statusCode = 400) => Object.assign(new Error(reason), { statusCode, reason });
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const own = (o, id) => (Object.hasOwn(o, id) ? o[id] : null);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
/** The Monday (UTC) of the week `ms` is in, as a day. */
export const mondayOf = (ms) => { const d = new Date(ms), back = (d.getUTCDay() + 6) % 7; return dayOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back)); };
/** The whole week a note sent in the week of `monday` reports: the Monday to Sunday before it. */
export const weekBefore = (monday) => { const m = Date.parse(`${monday}T00:00:00Z`); return { from: dayOf(m - 7 * DAY), to: dayOf(m - DAY) }; };

/**
 * @param {object} d
 * @param {(m:object)=>Promise<{ok:boolean,status:number|null,code:string|null}>} d.send  sendListEmail (src/email.js)
 * @param {string} d.secret  signs the form token and the links, and keys the mailbox hashes
 * @param {{takeConfirm:Function,returnConfirm:Function,takeDaily:Function,returnDaily:Function}} d.caps  the newsletter's caps
 * @param {(seller:string)=>boolean} d.listed  the index holds this seller as a listing now
 * @param {()=>boolean} d.indexReady  false while the index is still loading (nothing is judged then)
 * @param {(seller:string, digest:string)=>Promise<boolean>} d.proofHeld  the origin serves this digest now
 * @param {(seller:string, w:{from:string,to:string})=>Promise<object>} d.activity  listing activity between()
 * @param {(seller:string)=>string[]} d.topicsOf  sellerTopics of the listing's rows
 * @param {()=>Promise<object|null>} d.searchCounts  readSearchCounts
 * @param {()=>string|null} d.adsUrl  the ad guide while it is served
 * @param {(seller:string)=>string} d.statusUrl  the listing's status page
 * @param {(sellers:string[])=>Promise<Map<string,number>>} d.firstBought  listing activity firstBought(), for the first purchase email
 */
export function createWeeklyNote({
  dir = dataRoot(), send, secret = "", baseUrl = "https://agent402.tools", on = () => weeklyNoteOn(), asked = () => weeklyNoteAsked(), now = () => Date.now(), log = console.log,
  sender = () => newsletterSender(), caps, listed = () => false, indexReady = () => false, proofHeld = async () => false,
  activity = async () => { throw new Error("no activity"); }, topicsOf = () => [], searchCounts = async () => null, adsUrl = () => null, statusUrl = () => baseUrl, onRecords = () => {},
  firstSaleOn = () => firstSaleMailOn(), firstBought = async () => { throw new Error("no record"); },
  gapMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), previousSecret = "",
} = {}) {
  const doc = createJsonDocument({ file: join(dir, "seller-weekly-note.json"), log });
  const shape = (j) => ({ subs: isObj(j?.subs) ? j.subs : {}, never: isObj(j?.never) ? j.never : {}, asks: isObj(j?.asks) ? j.asks : {}, boxes: isObj(j?.boxes) ? j.boxes : {}, cycle: isObj(j?.cycle) ? j.cycle : null, gone: Number.isSafeInteger(j?.gone) ? j.gone : 0, pause: Number.isFinite(j?.pause) ? j.pause : 0, late: Number.isSafeInteger(j?.late) ? j.late : 0, offSince: Number.isFinite(j?.offSince) ? j.offSince : null });
  const ready = trackStoreReady(doc.load(null).then(() => {}));
  async function write(fn) {
    await ready;
    const r = await doc.update((b) => { const s = shape(b); return fn(s) === SKIP_UPDATE ? SKIP_UPDATE : s; }, { fallback: null });
    if (!r.ok) { log("[seller-weekly-note] a store write failed"); throw bad("unavailable", 503); }
    const s = shape(r.body), h = Object.keys(s.subs).length > 0 || Object.keys(s.never).length > 0 || Object.keys(s.boxes).length > 0;
    // /privacy describes the note while any address or do-not-mail code is held (src/seller-weekly-note-legal.js),
    // and the first purchase email while any choice of it is.
    const f = Object.values(s.subs).some((x) => x.firstSale);
    if (h !== held || f !== heldFirst) { held = h; heldFirst = f; try { onRecords(h, f); } catch { /* a notice never fails a write */ } }
    return s;
  }
  let held = null, heldFirst = null;
  const read = () => write(() => SKIP_UPDATE);

  const mac = (text) => createHmac("sha256", secret).update(text).digest("base64url").slice(0, 32);
  const sign = (id, purpose) => mac(`seller-weekly-note-${purpose}:${id}`);
  // The secret before the last change (src/newsletter.js says why): a code or a link made with either is honored.
  const prev = previousSecret && !secretEqual(previousSecret, secret) ? String(previousSecret) : "";
  const signedBy = (sec, id, k, purpose) => secretEqual(createHmac("sha256", sec).update(`seller-weekly-note-${purpose}:${id}`).digest("base64url").slice(0, 32), k);
  const linkOk = (id, k, purpose) => Boolean(secret) && typeof id === "string" && (purpose === "stop" ? BOX_RE : SUB_RE).test(id) && typeof k === "string" && (signedBy(secret, id, k, purpose) || (Boolean(prev) && signedBy(prev, id, k, purpose)));
  const link = (id, purpose) => `${baseUrl}${WEEKLY_NOTE_PATH}/${purpose}?id=${id}&k=${sign(id, purpose)}`;
  /** The offset a topic's count is moved by before it is put in a range: keyed, so nobody outside can work it out,
   *  and fixed for one listing, topic and week, so asking again shows the same range. */
  const offsetFor = (seller, topic, week) => (createHmac("sha256", String(secret)).update(`seller-weekly-note-offset:${seller}\n${topic}\n${week}`).digest().readUInt32BE(0) % (2 * NOTE_OFFSET_MAX + 1)) - NOTE_OFFSET_MAX;
  /** A short id of the secret, stored with every code made with it (`k`): scripts/erase-subject.js reads it to know
   *  which codes the secret it was given can find. A code under an older secret keeps its id and its own clock. */
  const keyId = weeklyNoteKeyId(secret);
  const boxCode = (email) => weeklyNoteMailboxCode(secret, email);
  const prevKeyId = prev ? weeklyNoteKeyId(prev) : "";
  const codesOf = (email) => (prev ? [boxCode(email), weeklyNoteMailboxCode(prev, email)] : [boxCode(email)]);
  /** Stored codes that neither secret set here made: nobody can say whose they are, so no signup is taken. */
  const otherKeyCodes = (s) => [...Object.values(s.never), ...Object.values(s.boxes)].filter((v) => v?.k !== keyId && !(prevKeyId && v?.k === prevKeyId)).length;
  const keyFaultWords = (n) => `${n} stored code(s) were made with another secret. Set NEWSLETTER_SECRET_PREVIOUS to the value NEWSLETTER_SECRET had before it was changed`;
  /** The mailbox's codes made under the previous secret are moved under the current one. */
  function rekey(s, email) {
    if (!prev) return;
    const cur = boxCode(email), old = weeklyNoteMailboxCode(prev, email);
    if (Object.hasOwn(s.never, old)) { s.never[cur] = { at: Math.max(Number(s.never[cur]?.at) || 0, Number(s.never[old]?.at) || 0), k: keyId }; delete s.never[old]; }
    if (Object.hasOwn(s.boxes, old)) { s.boxes[cur] = { at: [...(Array.isArray(s.boxes[cur]?.at) ? s.boxes[cur].at : []), ...(Array.isArray(s.boxes[old]?.at) ? s.boxes[old].at : [])].sort((a, b) => a - b), k: keyId }; delete s.boxes[old]; }
  }
  let faultSaidAt = -Infinity;
  const enabled = () => on() && Boolean(secret) && typeof send === "function" && Boolean(caps);
  const firstOn = () => enabled() && firstSaleOn();
  /** The box is offered: the switch is on and our record, read now, shows no earlier purchase. Unreadable, it is not. */
  async function firstSaleOpen(seller) {
    if (!firstOn()) return false;
    try { return !(await firstBought([seller])).has(seller); } catch { return false; }
  }

  // ---- the form's token: this seller, proved with this digest, until `exp` --------
  const formSig = (seller, digest, exp) => mac(`seller-weekly-note-form:${seller}\n${digest}\n${exp}`);
  /** The hidden fields of the form drawn in the answer to a passed owner proof, or null while off. */
  function formFields(seller, digest) {
    if (!enabled() || typeof seller !== "string" || !DIGEST_RE.test(String(digest))) return null;
    const exp = now() + FORM_TTL_MS;
    return { seller, digest, exp, sig: formSig(seller, digest, exp) };
  }
  const formOk = ({ seller, digest, exp, sig }) => typeof seller === "string" && seller.length <= 512 && DIGEST_RE.test(String(digest)) && Number.isSafeInteger(Number(exp)) && Number(exp) > now() && Number(exp) <= now() + FORM_TTL_MS && typeof sig === "string" && secretEqual(formSig(seller, digest, Number(exp)), sig);

  const expired = (x, t) => x.status === "pending" && (x.confirmSentAt ? t > x.confirmSentAt + PENDING_TTL_MS : t > x.createdAt + WAIT_MAX_MS);
  const dropExpired = (s, t) => { let n = 0; for (const [id, x] of Object.entries(s.subs)) if (expired(x, t)) { delete s.subs[id]; n++; } for (const [k, v] of Object.entries(s.asks)) if (v?.d !== dayOf(t)) { delete s.asks[k]; n++; } for (const [k, v] of Object.entries(s.boxes)) if (!boxTimes(v, t).length) { delete s.boxes[k]; n++; } return n; };
  /** The times, inside the window, a mailbox's code was counted. */
  const boxTimes = (box, t) => (Array.isArray(box?.at) ? box.at : []).filter((v) => Number.isFinite(v) && t - v < MAILBOX_WINDOW_MS);
  const lastOf = (box) => (Array.isArray(box?.at) && box.at.length ? maxOf(box.at.filter(Number.isFinite)) : 0);
  const trimBoxes = (m) => { for (const [d] of Object.entries(m).sort((a, b) => lastOf(a[1]) - lastOf(b[1])).slice(0, Math.max(0, Object.keys(m).length - MAX_NEVER))) delete m[d]; };
  const trim = (m) => { for (const [d] of Object.entries(m).sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0)).slice(0, Math.max(0, Object.keys(m).length - MAX_NEVER))) delete m[d]; };

  /**
   * A signup from the proven page's form. Throws a refusal (`reason`: off,
   * expired, email, unavailable); otherwise answers { ok: true } whatever the
   * store holds for the address, and the link goes out as the cap allows.
   * `firstSale` is the box for the one email at the first purchase: a confirmed
   * address that ticks it later is sent a link too, since its first one did not ask.
   */
  async function signup({ seller, digest, exp, sig, email, firstSale = false } = {}) {
    if (!enabled()) throw bad("off", 503);
    if (!formOk({ seller, digest, exp, sig }) || !listed(seller)) throw bad("expired", 403);
    const em = String(email ?? "").trim().toLowerCase();
    if (em.length > 254 || !EMAIL_RE.test(em) || /[\u0000-\u0020\u007f]/.test(em)) throw bad("email");
    const t = now(), fresh = `sn_${randomBytes(9).toString("base64url")}`, code = boxCode(em), today = dayOf(t), first = firstSale === true && firstOn();
    let fault = 0;
    await write((s) => {
      dropExpired(s, t);
      fault = otherKeyCodes(s);
      if (fault) return undefined;
      rekey(s, em);
      if (Object.hasOwn(s.never, code)) return undefined;
      const mine = Object.values(s.subs).filter((x) => x.seller === seller);
      if (mine.some((x) => x.status === "active" && boxCode(x.email) === code && (!first || x.firstSale))) return undefined;
      const asks = own(s.asks, seller)?.d === today ? s.asks[seller].n : 0;
      if (asks >= SELLER_CONFIRMS_PER_DAY || Object.keys(s.subs).length >= MAX_SUBS) return undefined;
      const same = mine.find((x) => x.status === "pending" && boxCode(x.email) === code);
      if (same && Boolean(same.firstSale) === first && (Number.isFinite(same.want) || t - (same.confirmSentAt || 0) < CONFIRM_GAP_MS)) return undefined;
      // One mailbox, however many listings name it: a few links a day and a few in 30 days, then none, with the same answer.
      const box = boxTimes(own(s.boxes, code), t);
      if (box.filter((v) => t - v < DAY).length >= MAILBOX_CONFIRMS_PER_DAY || box.length >= MAILBOX_CONFIRMS_30_DAYS) return undefined;
      s.boxes[code] = { at: [...box, t], k: keyId }; trimBoxes(s.boxes);
      for (const x of mine) if (x.status === "pending") delete s.subs[x.id];
      s.asks[seller] = { d: today, n: asks + 1 };
      s.subs[fresh] = { id: fresh, seller, email: em, digest: String(digest), status: "pending", consent: WEEKLY_NOTE_CONSENT, createdAt: t, want: t, ...(first ? { firstSale: { v: FIRST_SALE_CONSENT, at: t, state: "asked" } } : {}) };
      return undefined;
    });
    // Codes another secret made cannot be checked against this address: nobody new is taken, with the usual answer.
    if (fault) { if (t - faultSaidAt >= 3_600_000) { faultSaidAt = t; log(`[seller-weekly-note] signups are not taken: ${keyFaultWords(fault)}.`); } return { ok: true }; }
    track(drain().catch(() => log("[seller-weekly-note] a confirm email was not finished")));
    // One answer whatever happened, so the form says nothing about an address: not that it is held, stopped or at
    // its limit. The answer's own words tell an owner what to do if no email comes.
    return { ok: true };
  }
  const work = new Set();
  const track = (p) => { work.add(p); p.finally(() => work.delete(p)); };

  let lineUp = Promise.resolve();
  const drain = () => { const p = lineUp.then(drainLine); lineUp = p.catch(() => {}); return p; };
  /** Sends the links that wait, first come, first served, each on a place of the newsletter's confirm cap. */
  async function drainLine() {
    while (enabled()) {
      const t = now();
      let x = null;
      // Claimed before the send, so two servers never send two links.
      await write((s) => {
        x = null;
        const skip = dropExpired(s, t) ? undefined : SKIP_UPDATE;
        const next = Object.values(s.subs).filter((y) => y.status === "pending" && Number.isFinite(y.want) && !(y.hold > t) && !(t - y.claim <= CONFIRM_GAP_MS)).sort((a, b) => a.want - b.want)[0];
        if (!next) return skip;
        next.claim = t;
        // Switched off since the box was ticked: the email does not name it, so confirming must not start it.
        if (next.firstSale && !firstOn()) delete next.firstSale;
        x = { ...next };
        return undefined;
      });
      if (!x) return;
      const release = (later, sent) => write((s) => {
        const y = own(s.subs, x.id);
        if (y?.status !== "pending") return SKIP_UPDATE;
        delete y.claim;
        if (later) y.hold = now() + CONFIRM_GAP_MS; else { delete y.want; delete y.hold; if (sent) y.confirmSentAt = now(); else delete s.subs[x.id]; }
        return undefined;
      });
      if (!await caps.takeConfirm()) { await release(true, false); return; }
      const stopUrl = link(boxCode(x.email), "stop");
      const r = await send({ to: x.email, ...buildNoteConfirmEmail({ seller: x.seller, url: link(x.id, "confirm"), stopUrl, sender: sender(), also: x.firstSale ? FIRST_SALE_CONFIRM : "" }), replyTo: sender().contact, headers: { "List-Unsubscribe": `<${stopUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }, idempotencyKey: `snc-${x.id}` });
      const sent = r.ok || (r.status === 409 && r.code === "invalid_idempotent_request");
      // Never taken by the provider (its limit, or our key): the place goes back.
      const untaken = [401, 403, 429].includes(r.status);
      const later = !sent && (untaken || r.status === null || r.status >= 500 || r.status === 408 || r.status === 409);
      if (untaken) await caps.returnConfirm();
      await release(later, sent);
      if (sent) continue;
      log(`[seller-weekly-note] a confirm email was refused (HTTP ${r.status ?? "none"}${r.code ? ` ${r.code}` : ""})${later ? "; it stays in line" : ""}`);
      if (later) return;
    }
  }

  async function confirm(id, k) {
    // Switched off (or unable to send), no address is added: a link from before confirms nothing.
    if (!enabled() || !linkOk(id, k, "confirm")) return { ok: false, reason: "invalid" };
    const t = now();
    let ok = false;
    try {
      await write((s) => {
        const x = own(s.subs, id);
        ok = Boolean(x) && !expired(x, t);
        if (!ok || x.status === "active") return SKIP_UPDATE;
        // One address a listing: the one confirmed last.
        // The week under way is not sent: the first note is the next Monday's, a whole week after this. The same
        // mailbox asking again (to add the first purchase email) keeps its place, unless a send of its is under way.
        let week = mondayOf(t);
        for (const y of Object.values(s.subs)) if (y.seller === x.seller && y.status === "active") { if (!y.claim && y.week && codesOf(x.email).includes(boxCode(y.email))) week = y.week; delete s.subs[y.id]; }
        x.status = "active"; x.confirmedAt = t; x.week = week;
        if (x.firstSale) { if (firstOn()) { x.firstSale.state = "watching"; x.firstSale.since = t; } else delete x.firstSale; }
        for (const f of ["confirmSentAt", "want", "hold", "claim"]) delete x[f];
        return undefined;
      });
    } catch { return { ok: false, reason: "unavailable" }; }
    return ok ? { ok: true } : { ok: false, reason: "invalid" };
  }
  /** "open", "done" (already pressed) or "gone", for the page behind a confirm link. */
  async function confirmState(id, k) {
    if (!enabled() || !linkOk(id, k, "confirm")) return "gone";
    try { const x = own((await read()).subs, id); return !x || expired(x, now()) ? "gone" : x.status === "active" ? "done" : "open"; }
    catch { return "open"; }
  }
  /** Whether a confirm link's signup also asks for the first purchase email, for the page's words. */
  async function firstSaleAsked(id, k) {
    if (!firstOn() || !linkOk(id, k, "confirm")) return false;
    try { return Boolean(own((await read()).subs, id)?.firstSale); } catch { return false; }
  }
  /** Deletes the signup, on or off. A link whose signup is already gone is answered ok too. */
  async function unsubscribe(id, k) {
    if (!linkOk(id, k, "unsubscribe")) return { ok: false, reason: "invalid" };
    try { await write((s) => { if (!own(s.subs, id)) return SKIP_UPDATE; delete s.subs[id]; return undefined; }); }
    catch { return { ok: false, reason: "unavailable" }; }
    return { ok: true };
  }
  /** "Don't email me again", from a confirm email: every signup of the mailbox goes, and none mails it again. */
  async function stopMail(code, k) {
    if (!linkOk(code, k, "stop")) return { ok: false, reason: "invalid" };
    const t = now();
    try {
      await write((s) => {
        const mine = Object.values(s.subs).filter((x) => codesOf(x.email).includes(code));
        if (!mine.length && Object.hasOwn(s.never, code)) return SKIP_UPDATE;
        for (const x of mine) delete s.subs[x.id];
        // With the address at hand the code is written under the current secret; with none it is the link's own
        // code, under the id of the secret that signed the link.
        if (mine.length) rekey(s, mine[0].email);
        s.never[mine.length ? boxCode(mine[0].email) : code] = { at: t, k: mine.length || signedBy(secret, code, k, "stop") ? keyId : prevKeyId }; trim(s.never);
        return undefined;
      });
    } catch { return { ok: false, reason: "unavailable" }; }
    return { ok: true };
  }

  /** Not sending (switched off, or a mail setting missing): remember since when, and delete every record LIST_KEEP_MS
   *  later. Sending again: forget it. The clock reads whether notes can go out, not the switch alone, so an address
   *  is never kept on a server that cannot mail it. */
  async function endList(s0, t) {
    const holds = Object.keys(s0.subs).length > 0 || Object.keys(s0.never).length > 0 || Object.keys(s0.boxes).length > 0;
    if (enabled() ? s0.offSince === null : !holds || (s0.offSince !== null && t - s0.offSince < LIST_KEEP_MS)) return;
    let ended = false;
    await write((s) => {
      ended = false;
      if (enabled()) { s.offSince = null; return undefined; }
      if (s.offSince === null) { s.offSince = t; return undefined; }
      if (t - s.offSince < LIST_KEEP_MS) return SKIP_UPDATE;
      s.subs = {}; s.never = {}; s.asks = {}; s.boxes = {}; s.offSince = null; ended = true;
      return undefined;
    });
    if (ended) log("[seller-weekly-note] switched off: every address was deleted");
  }

  /** One signup's note for the week of `monday`: "sent", "refused" (a claim too old to repeat), "permanent" (a 4xx that is no limit; `permanent` says which), "missed", "dropped", "wait", "cap", "limit" or "gone". */
  async function sendOne(id, monday) {
    const t = now();
    const x0 = own((await read()).subs, id);
    if (!x0 || x0.status !== "active" || !(String(x0.week || "") < monday)) return "gone";
    // The listing and the proof, read now. A failed check is read again later, and gives the week up after a day.
    if (!(x0.check?.week === monday && x0.check.hold > t)) {
      let fit = false;
      try { fit = listed(x0.seller) && await proofHeld(x0.seller, x0.digest) === true; } catch { fit = false; }
      if (!fit) {
        let out = "wait";
        await write((s) => {
          const x = own(s.subs, id);
          if (!x || x.status !== "active") return SKIP_UPDATE;
          const first = x.check?.week === monday ? x.check.first : t;
          if (t - first < CHECK_GIVE_UP_MS) { x.check = { week: monday, first, hold: t + CHECK_GAP_MS }; out = "wait"; return undefined; }
          delete x.check; delete x.claim; x.week = monday; x.misses = (x.misses || 0) + 1;
          if (x.misses >= MAX_MISSES) { delete s.subs[id]; out = "dropped"; } else out = "missed";
          return undefined;
        });
        return out;
      }
    } else return "wait";
    // A claim too old to repeat safely is left alone: the week is done.
    if (x0.claim?.week === monday && t - x0.claim.at > RESEND_CLAIM_MS) {
      await write((s) => { const x = own(s.subs, id); if (!x) return SKIP_UPDATE; x.week = monday; delete x.claim; delete x.check; return undefined; });
      return "refused";
    }
    const window = weekBefore(monday);
    let mail;
    try {
      const [act, stored] = [await activity(x0.seller, window), await searchCounts().catch(() => null)];
      mail = buildWeeklyNoteEmail({ seller: x0.seller, activity: act, misses: topicMisses(stored, topicsOf(x0.seller), window, { jitter: (topic) => offsetFor(x0.seller, topic, monday) }), statusUrl: statusUrl(x0.seller), unsubscribeUrl: link(id, "unsubscribe"), adsUrl: adsUrl(), sender: sender() });
    } catch { return "wait"; }
    // One place of the day's cap a claim, not an attempt: a claim that is tried again was counted when it was made.
    const counted = x0.claim?.week === monday;
    if (!counted && !await caps.takeDaily()) return "cap";
    // Claimed in the store before the send; the first claim's time is kept, since the provider's key dates from it.
    let mine = false;
    await write((s) => {
      const x = own(s.subs, id);
      mine = Boolean(x) && x.status === "active" && String(x.week || "") < monday;
      if (!mine) return SKIP_UPDATE;
      delete x.check;
      if (x.claim?.week !== monday) x.claim = { week: monday, at: now() };
      return undefined;
    });
    // An unsubscribe that landed since the first read: nothing goes out.
    if (!mine) { if (!counted) await caps.returnDaily(); return "gone"; }
    if (!leaseStillHeld(TICK_LEASE)) return "wait"; // the claim and its place stand for the next try
    const unsub = link(id, "unsubscribe");
    const r = await send({ to: x0.email, ...mail, replyTo: sender().contact, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }, idempotencyKey: `sn-${id}-${monday}` });
    const sent = r.ok || (r.status === 409 && r.code === "invalid_idempotent_request");
    if (!sent && [401, 403, 429].includes(r.status)) {
      // Refused before the provider took it. With no earlier try under this claim nothing can have gone out, so it
      // is not claimed and not counted today. After a try that got no answer, or under a claim an earlier
      // run made (`counted`: a server that died after the provider took the note wrote nothing down), the note may
      // be out already: the claim stays, so it is repeated only while the provider still holds its key, and never after.
      let untried = false;
      await write((s) => { const x = own(s.subs, id); untried = !counted && Boolean(x?.claim) && !x.claim.tried; if (!untried) return SKIP_UPDATE; delete x.claim; return undefined; });
      if (untried) await caps.returnDaily();
      return "limit";
    }
    const final = sent || (r.status !== null && r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 409);
    // No answer, or a 5xx: the claim stays, and a later tick repeats it under the same key.
    if (!final) { await write((s) => { const x = own(s.subs, id); if (!x?.claim || x.claim.tried) return SKIP_UPDATE; x.claim.tried = true; return undefined; }); return "wait"; }
    if (sent) { await write((s) => { const x = own(s.subs, id); if (!x) return SKIP_UPDATE; x.week = monday; delete x.claim; x.misses = 0; delete x.strikes; delete x.refusedWeek; delete x.refusedAt; x.lastSentAt = now(); const c = cycleOf(s, monday); c.ok++; delete c.refused[id]; return undefined; }); return "sent"; }
    // A 4xx that is not a limit: the provider took nothing. Whether it says something about this address or about
    // our own settings is judged by the run (tickOnce), which sees how many sends ended the same way. Nothing is
    // deleted or marked here; a first try gives its claim and its place back.
    // The refusal is this listing's turn: it goes to the back of the order, so one refused address is never tried
    // ahead of sellers who are waiting. `before` says it was refused in an earlier week's run too.
    let untried = false, before = false;
    await write((s) => { const x = own(s.subs, id); if (!x) return SKIP_UPDATE; untried = !counted && Boolean(x.claim) && !x.claim.tried; if (untried) delete x.claim; before = Boolean(x.refusedWeek) && x.refusedWeek < monday; x.refusedWeek = monday; x.refusedAt = now(); cycleOf(s, monday).refused[id] = 1; return undefined; });
    if (untried) await caps.returnDaily();
    permanent = { id, way: `${r.status} ${r.code || ""}`.trim(), before };
    return "permanent";
  }

  let permanent = null; // the last send a 4xx ended: { id, way, before }
  /** After a run that was not stopped: each refused send's week is done. Whether it counts against the address is
   *  judged when the week's cycle closes (closeCycle), on the whole week's sends. */
  async function settleRefused(list, monday, out) {
    await write((s) => {
      out.refused = 0;
      for (const p of list) { const x = own(s.subs, p.id); if (!x || x.status !== "active") continue; x.week = monday; delete x.claim; delete x.check; out.refused++; }
      return undefined;
    });
  }
  /**
   * The week's cycle: how many notes the provider accepted and which signups it refused, over every run of the week,
   * stopped or not. When a later week begins, the cycle closes: a refused address gets a strike if at least
   * OTHERS_ACCEPTED_MIN of the week's OTHER sends were accepted, so a week in which much was refused, which is a
   * fault of ours, counts against nobody. An accepted send clears the strikes. At STRIKES_TO_DELETE the address is
   * deleted, at most max(1, DELETE_SHARE_WEEK of the list) in one week; the rest wait, and are still sent to.
   */
  const cycleOf = (s, monday) => (s.cycle?.week === monday ? s.cycle : (s.cycle = { week: monday, ok: 0, refused: {} }));
  async function closeCycle(monday, out) {
    const c0 = (await read()).cycle;
    if (!c0 || !(c0.week < monday)) return;
    await write((s) => {
      const c = s.cycle; out.rejected = 0;
      if (!c || !(c.week < monday)) return SKIP_UPDATE;
      const ids = Object.keys(isObj(c.refused) ? c.refused : {}), accepted = Number(c.ok) || 0, others = accepted + ids.length - 1;
      if (others > 0 && accepted / others >= OTHERS_ACCEPTED_MIN) for (const id of ids) { const x = own(s.subs, id); if (x?.status === "active") x.strikes = (x.strikes || 0) + 1; }
      const active = Object.values(s.subs).filter((x) => x.status === "active");
      const most = Math.max(1, Math.floor(active.length * DELETE_SHARE_WEEK));
      for (const x of active.filter((y) => (y.strikes || 0) >= STRIKES_TO_DELETE).sort((a, b) => b.strikes - a.strikes || a.confirmedAt - b.confirmedAt).slice(0, most)) { delete s.subs[x.id]; out.rejected++; }
      s.gone += out.rejected;
      s.cycle = { week: monday, ok: 0, refused: {} };
      return undefined;
    });
    if (out.rejected) log(`[seller-weekly-note] deleted ${out.rejected} address${out.rejected === 1 ? "" : "es"} the provider refused in ${STRIKES_TO_DELETE} separate weeks while the other sends went through`);
  }

  /** When a signup last had its turn: a note sent, or a send the provider refused. */
  const turn = (x) => Math.max(x.lastSentAt || 0, x.refusedAt || 0);
  const firstSalePass = createFirstSalePass({ on: firstOn, read, write, link, send, caps, sender, listed, indexReady, proofHeld, statusUrl, firstBought, leaseHeld: () => leaseStillHeld(TICK_LEASE), now, sleep, gapMs, log });
  let ticking = false;
  async function tickOnce() {
    if (ticking) return { busy: true };
    ticking = true;
    const out = { sent: 0, missed: 0, dropped: 0, refused: 0, rejected: 0, late: 0, stopped: null };
    try {
      const t = now(), s0 = await read();
      // The deletions run first and whether or not a note can be sent.
      await write((s) => (dropExpired(s, t) ? undefined : SKIP_UPDATE));
      await endList(s0, t);
      if (!enabled()) return { ...out, stopped: "off" };
      await drain();
      // The one email at a first purchase, on every tick. Whatever goes wrong in it, the weekly notes go on.
      if (firstOn()) try { out.firstSale = await firstSalePass(); } catch { log("[seller-weekly-note] the first purchase emails could not be looked at; tried again on the next run"); }
      const monday = mondayOf(t);
      if (t < Date.parse(`${monday}T00:00:00Z`) + SEND_HOUR_UTC * 3_600_000) return { ...out, stopped: "not-yet" };
      // Judged only against a loaded index: a seller is never called gone while it is still being read in.
      if (!indexReady()) return { ...out, stopped: "index" };
      // A week's notes that could not all go out on Monday are carried to the following days of that week. One still
      // unsent when the next week begins is more than 6 days late: it is skipped and counted, never sent stale, and
      // the signup gets the new week's note in its turn.
      const prev = mondayOf(Date.parse(`${monday}T00:00:00Z`) - DAY), weekStart = Date.parse(`${monday}T00:00:00Z`);
      const lateNow = (x) => x.status === "active" && String(x.week || "") < prev && x.confirmedAt < weekStart - 7 * DAY + SEND_HOUR_UTC * 3_600_000 && x.late !== prev;
      if (Object.values(s0.subs).some(lateNow)) {
        await write((s) => { let n = 0; for (const x of Object.values(s.subs)) if (lateNow(x)) { x.late = prev; n++; } if (!n) return SKIP_UPDATE; s.late += n; out.late = n; return undefined; });
        if (out.late) log(`[seller-weekly-note] skipped ${out.late} note${out.late === 1 ? "" : "s"} more than 6 days late (the week of ${prev}); the new week's note is sent instead`);
      }
      await closeCycle(monday, out);
      const s1 = await read();
      // Stopped a while ago because sends were being refused the same way: not yet tried again.
      if (s1.pause > t) return { ...out, stopped: "paused" };
      const due = Object.values(s1.subs).filter((x) => x.status === "active" && String(x.week || "") < monday).sort((a, b) => turn(a) - turn(b) || a.confirmedAt - b.confirmedAt); // never tried first, then the longest wait
      const refusedNow = [], ways = {};
      let fresh = 0;
      let attempts = 0;
      for (const x of due) {
        if (!leaseStillHeld(TICK_LEASE)) { out.stopped = "lease"; break; }
        const r = await sendOne(x.id, monday);
        if (r === "cap") { out.stopped = "daily-cap"; break; }
        if (r === "limit") { out.stopped = "provider"; break; }
        if (r === "sent" || r === "permanent") attempts++;
        if (r === "permanent") {
          refusedNow.push(permanent);
          // Many addresses refused the same way, none of them refused in an earlier week, is our own setting and not
          // their addresses: stop, delete nobody, try later. One refused before says nothing new, and stops nobody.
          if (!permanent.before) { fresh++; const n = (ways[permanent.way] = (ways[permanent.way] || 0) + 1); if (n >= REJECT_STOP_MIN && fresh / attempts > REJECT_SHARE_MAX) { out.stopped = "rejections"; break; } }
        } else if (r in out) out[r]++;
        if (r === "sent") await sleep(gapMs);
      }
      if (out.stopped === "rejections") {
        await write((s) => { s.pause = t + CHECK_GAP_MS; return undefined; });
        log(`[seller-weekly-note] stopped: ${refusedNow.length} of ${attempts} sends refused the same way (HTTP ${refusedNow.at(-1).way}); no address was deleted, and it is tried again in ${Math.round(CHECK_GAP_MS / 3_600_000)} hours`);
      } else if (refusedNow.length) await settleRefused(refusedNow, monday, out);
      if (out.sent || out.dropped || out.refused) log(`[seller-weekly-note] sent ${out.sent}, missed ${out.missed}, refused ${out.refused}, deleted ${out.dropped}${out.stopped ? `, stopped: ${out.stopped}` : ""}`);
      return out;
    } finally { ticking = false; }
  }
  const tick = leased(TICK_LEASE, { ttlMs: 900_000, log }, tickOnce);

  /** Counts for the operator: never an address or a seller. */
  async function stats() {
    const s = await read(), all = Object.values(s.subs), monday = mondayOf(now()), otherKey = otherKeyCodes(s);
    // Codes still under the previous secret: it is needed until none is left, and the count says how many.
    const previousKey = prevKeyId ? [...Object.values(s.never), ...Object.values(s.boxes)].filter((v) => v?.k === prevKeyId).length : 0;
    return {
      suppressionKeys: { ok: otherKey === 0, otherKey, previousKey, ...(otherKey ? { missing: "NEWSLETTER_SECRET_PREVIOUS" } : {}) },
      warnings: [...(otherKey ? [`Signups are not taken: ${keyFaultWords(otherKey)}, and keep it set while suppressionKeys.previousKey is above 0.`] : []), ...(previousKey ? [`Previous secret still needed: ${previousKey} code(s). Keep NEWSLETTER_SECRET_PREVIOUS set until this count reads 0.`] : [])],
      enabled: enabled(), pending: all.filter((x) => x.status === "pending").length, active: all.filter((x) => x.status === "active").length,
      dueThisWeek: all.filter((x) => x.status === "active" && String(x.week || "") < monday).length, doNotEmail: Object.keys(s.never).length, mailboxCodes: Object.keys(s.boxes).length, skippedLate: s.late, deletedRefused: s.gone, pausedUntil: s.pause > now() ? new Date(s.pause).toISOString() : null,
      firstSale: { enabled: firstOn(), ...firstSaleCounts(all) },
      deletesListAt: s.offSince ? new Date(s.offSince + LIST_KEEP_MS).toISOString() : null,
    };
  }

  let timer = null;
  function start({ intervalMs = 10 * 60_000, firstMs = 90_000 } = {}) {
    if (timer) return;
    const run = () => { tick().catch((e) => log(`[seller-weekly-note] tick failed: ${e?.statusCode === 503 ? "store unavailable" : String(e?.name || "error")}`)); };
    timer = setInterval(run, intervalMs); timer.unref?.();
    read().catch(() => {}); // so /privacy knows from the start whether anything is held
    setTimeout(run, firstMs).unref?.();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }
  return { enabled, firstSaleOn: firstOn, firstSaleOpen, firstSaleAsked, formFields, signup, confirm, confirmState, unsubscribe, stopMail, linkOk, link, tick, stats, offsetFor, start, stop, idle: async () => { while (work.size) await Promise.allSettled([...work]); } };
}
