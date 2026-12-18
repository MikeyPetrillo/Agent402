// The operator sign-in watch: one word that pages when an operator credential
// is used in a way the owner did not do before.
//
// The operator access record (src/operator-access-record.js) keeps who signed
// in; nobody reads it until something pages. This module compares each use of
// a credential with what that credential did in the last KEEP_DAYS days and
// raises an event for:
//   - first-use: a person's credential (the shared token, a passkey, an actor
//     token that may open a browser session) that is not on file, or was not
//     used for KEEP_DAYS days. A passkey someone else enrolled shows here.
//   - new-country: a person's credential used from a country it was never used
//     from (CF-IPCountry, read only on a request proven to come through the
//     CDN; a request that did not is a place of its own, "--").
//   - new-network: a TOKEN typed at the sign-in form from an address block
//     (IPv4 /16, IPv6 /32) it never signed in from. A passkey sign-in is not
//     held to this: a passkey cannot be copied off its device.
//
// WHAT NEVER PAGES. An automation's token (an actor without `session`) is
// recorded and raises nothing: it opens its own routes only, and its runners
// change address all day. Header use of the shared token is held to the
// country alone, for the same reason. A place is paged once and is known from
// then on, so the owner's home, phone and office each count once at most.
// BASELINE: the first run takes the credentials and the sign-in clients of
// the access record as known, and a known credential's first country and first
// sign-in network are learned without an event.
//
// The word (operatorSignIn on /api/gateway-status) is for the operator and the
// status probe only, so a caller who was noticed cannot read that it was. It
// reads unexpected for HOLD_MS after an event, unknown until the store was
// read once. The events (what, which credential, the country code, a digest of
// the client) are on /__operator/access-record.json.
//
// HOW IT PAGES. By mail to the operator (sendOperatorNotice below), never by an
// issue: this repository's issues and workflow logs are public, and either
// would tell whoever holds a stolen credential that it was noticed. A burst of
// wrong credentials from one address (noteOperatorBurst, raised by
// src/server/operator-auth.js) goes the same way, at most one mail in
// BURST_MAIL_GAP_MS. An event is mailed once across containers: it is claimed
// in the document before the send and marked after it. A send that failed is
// tried again by the next status read while the event is under a day old, and
// the mail provider failing has a page of its own (the `email` word).
//
// State: one document (src/json-document.js) shared by every container, the
// judgment made inside its update, so one event is raised once. A store that
// does not answer keeps the observation and tries again.
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { emailEnabled, sendEmail } from "./email.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { OPERATOR_ACCESS_KEEP_DAYS, operatorAccessView, operatorClientDigest, operatorNetworkDigest } from "./operator-access-record.js";

export const OPERATOR_SIGN_IN_WATCH_DOC = "operator-sign-in-watch";
export const HOLD_MS = 24 * 3_600_000;
const KEEP_DAYS = OPERATOR_ACCESS_KEEP_DAYS;
const MAX_EVENTS = 50, MAX_CREDENTIALS = 200, MAX_PLACES = 300, PENDING_MAX = 200;
const RETRY_MS = 30_000, REFRESH_MS = 10_000;
const BURST_MAIL_GAP_MS = 6 * 3_600_000, MAIL_CLAIM_MS = 5 * 60_000;
const BURST = "burst";
const CREDENTIAL_RE = /^(?:[a-z0-9][a-z0-9-]{0,39}|passkey:[0-9a-f]{16})$/;
/** A request with no country proven by the CDN. */
export const NO_COUNTRY = "--";
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** The country a request is proven to come from, or NO_COUNTRY. */
export function operatorCountryOf(req) {
  const v = req?.viaCdn === true ? req.headers?.["cf-ipcountry"] : null;
  const c = typeof v === "string" ? v.trim().toUpperCase() : "";
  return /^[A-Z][A-Z0-9]$/.test(c) ? c : NO_COUNTRY;
}

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: OPERATOR_SIGN_IN_WATCH_DOC, file: process.env.OPERATOR_SIGN_IN_WATCH_FILE || join(dataRoot(), "operator-sign-in-watch.json"), log: () => {} }));
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const exists = (b) => Boolean(b) && typeof b === "object" && Boolean(b.credentials) && typeof b.credentials === "object";
let held = null;       // the last body read or written
let heldAt = 0;
let pending = new Map(); // observation key -> observation
let running = null;
let retry = null;

/** What the first run knows: the access record's credentials and sign-in clients, and the shared token. */
async function baseline(now) {
  const view = await operatorAccessView({ limit: 5_000, now });
  if (!view.stored) return null;
  const credentials = { legacy: { last: dayOf(now), places: {}, nets: {} } };
  for (const r of view.rows) {
    if (!r.actor || r.kind.startsWith("fail-") || r.kind === "passkey-clone" || r.actor === "passkey") continue;
    // This process's own unwritten rows are the uses being judged now.
    if (Date.parse(r.first) >= now - 60_000) continue;
    const c = (credentials[r.actor] ||= { last: r.day, places: {}, nets: {} });
    if (r.kind === "sign-in" && /^[0-9a-f]{16}$/.test(r.client)) c.nets[r.client] = r.day;
  }
  return { v: 1, credentials, events: [] };
}

const newest = (o, max) => Object.fromEntries(Object.entries(o).sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, max));
function prune(b, now) {
  const cutoff = dayOf(now - (KEEP_DAYS - 1) * 86_400_000);
  for (const [id, c] of Object.entries(b.credentials)) {
    if (!(c.last >= cutoff)) { delete b.credentials[id]; continue; }
    for (const k of ["places", "nets"]) c[k] = newest(Object.fromEntries(Object.entries(obj(c[k])).filter(([, d]) => d >= cutoff)), MAX_PLACES);
  }
  const ids = Object.keys(b.credentials);
  if (ids.length > MAX_CREDENTIALS) for (const id of ids.sort((x, y) => (b.credentials[x].last < b.credentials[y].last ? -1 : 1)).slice(0, ids.length - MAX_CREDENTIALS)) delete b.credentials[id];
  b.events = (Array.isArray(b.events) ? b.events : []).filter((e) => dayOf(e.at) >= cutoff).slice(-MAX_EVENTS);
  return b;
}

/** Judge one observation against the body, changing it. The event's reason, or null. */
export function judgeOperatorUse(b, o) {
  if (o.burst) {
    if (b.events.some((e) => e.why === BURST && o.at - e.at < BURST_MAIL_GAP_MS)) return null;
    b.events.push({ at: o.at, why: BURST, credential: null, country: o.country, client: o.client, signIn: false });
    return BURST;
  }
  const day = dayOf(o.at);
  const c = b.credentials[o.credential];
  const holdsNet = o.signIn && !o.credential.startsWith("passkey:");
  let why = null;
  if (!c) why = "first-use";
  else if (Object.keys(obj(c.places)).length && !c.places[o.country]) why = "new-country";
  else if (holdsNet && Object.keys(obj(c.nets)).length && !c.nets[o.net] && !c.nets[o.client]) why = "new-network";
  const next = (b.credentials[o.credential] = c || { last: day, places: {}, nets: {} });
  next.last = day;
  next.places = { ...obj(next.places), [o.country]: day };
  next.nets = { ...obj(next.nets), ...(holdsNet ? { [o.net]: day } : {}) };
  if (!why || !o.person) return null;
  b.events.push({ at: o.at, why, credential: o.credential, country: o.country, client: o.client, signIn: o.signIn });
  return why;
}

const knownToday = (o) => {
  const c = held?.credentials?.[o.credential], day = dayOf(o.at);
  return Boolean(c) && c.last === day && c.places?.[o.country] === day && (!o.signIn || o.credential.startsWith("passkey:") || c.nets?.[o.net] === day);
};

/**
 * Note one accepted use of an operator credential. `credential`: "legacy", an
 * actor's name or "passkey:<16 hex>"; `person`: it can open the console;
 * `signIn`: it was used at the sign-in form. Synchronous; never throws.
 */
export function noteOperatorCredentialUse(req, { credential, person = false, signIn = false, ip = null, now = Date.now() } = {}) {
  try {
    if (!CREDENTIAL_RE.test(String(credential))) return;
    const o = { at: now, credential, person: person === true, signIn: signIn === true, country: operatorCountryOf(req), net: operatorNetworkDigest(ip), client: operatorClientDigest(ip) };
    if (knownToday(o)) return;
    const k = `${credential}|${o.country}|${o.signIn ? o.net : ""}`;
    if (pending.has(k) || pending.size >= PENDING_MAX) return;
    pending.set(k, o);
    void flushOperatorSignInWatch();
  } catch { /* a watch never breaks a request */ }
}

/** Note a burst of wrong credentials from one address. Synchronous; never throws. */
export function noteOperatorBurst(req, { ip = null, now = Date.now() } = {}) {
  try {
    if (pending.has(BURST)) return;
    pending.set(BURST, { at: now, burst: true, country: operatorCountryOf(req), client: operatorClientDigest(ip) });
    void flushOperatorSignInWatch();
  } catch { /* a watch never breaks a request */ }
}

const WHY_TEXT = Object.freeze({
  "first-use": "was used for the first time in 90 days",
  "new-country": "was used from a country it was never used from",
  "new-network": "was typed at the sign-in form from a network it never signed in from",
});
/** The mail for a list of events. No address and no token; the record has the rest. */
export function operatorNoticeMail(events, baseUrl) {
  const lines = events.map((e) => `${new Date(e.at).toISOString()}  ${e.why === BURST ? "Ten or more wrong operator credentials came from one address within an hour" : `The operator credential "${e.credential}" ${WHY_TEXT[e.why] || "was used in a new way"}`} (country ${e.country === NO_COUNTRY ? "unknown" : e.country}, client ${e.client}).`);
  const text = `${lines.join("\n\n")}\n\nIf this was you, nothing is needed. If not, follow "Contain a leaked operator credential" in docs/runbook.md. Read the record at ${baseUrl}/__operator/access-record.json\n`;
  return { subject: "Agent402 operator access: please check", text, html: `<p>${text.trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n\n/g, "</p><p>")}</p>` };
}
// The notice goes to our own mailbox, so only our own site sends it: a
// self-hosted copy reads its events on the operator record.
const OWN_SITE = "https://agent402.tools";
const onOwnSite = () => { try { return new URL(String(process.env.BASE_URL || "")).origin === OWN_SITE; } catch { return false; } };
let notice = { enabled: () => emailEnabled() && onOwnSite(), send: (m) => sendEmail({ to: COMPANY_MAILBOXES.security, ...m }) };
let mailing = null;
const unmailed = (b, now) => (b?.events || []).filter((e) => !e.mailedAt && now - e.at < HOLD_MS && !(now - Number(e.mailClaimedAt || 0) < MAIL_CLAIM_MS));
/** Mail the operator what was raised and not yet mailed. Never rejects. */
export function sendOperatorNotice(now = Date.now()) {
  if (mailing) return mailing;
  if (!notice.enabled() || !unmailed(held, now).length) return Promise.resolve(false);
  mailing = (async () => {
    try {
      let mine = [];
      const claim = await docOf().update((b) => { mine = exists(b) ? unmailed(b, now) : []; for (const e of mine) e.mailClaimedAt = now; return mine.length ? b : SKIP_UPDATE; }, { fallback: null });
      if (!claim?.ok || !mine.length) return false;
      const sent = (await notice.send(operatorNoticeMail(mine, OWN_SITE))) === true;
      // Failed: the claim is dropped, so the next status read tries again.
      const r = await docOf().update((b) => { for (const e of exists(b) ? b.events : []) if (e.mailClaimedAt === now) { delete e.mailClaimedAt; if (sent) e.mailedAt = Date.now(); } return b; }, { fallback: null });
      if (r?.ok && exists(r.body)) { held = structuredClone(r.body); heldAt = Date.now(); }
      if (!sent) console.warn("[operator-sign-in] the operator notice was not sent; the next status read tries again");
      return sent;
    } catch { return false; } finally { mailing = null; }
  })();
  return mailing;
}

/** Judge what is waiting. Never rejects; what the store did not take is tried again. */
export function flushOperatorSignInWatch() {
  if (running) return running;
  running = (async () => {
    while (pending.size) {
      const batch = pending;
      pending = new Map();
      let raised = [];
      let ok = false;
      try {
        let base = null;
        const first = await docOf().read({ quiet: true });
        if (first?.ok && !exists(first.body)) base = await baseline(Date.now());
        if (first?.ok && (exists(first.body) || base)) {
          const r = await docOf().update((raw) => {
            raised = [];
            const b = prune(exists(raw) ? raw : structuredClone(base), Date.now());
            for (const o of batch.values()) { const why = judgeOperatorUse(b, o); if (why) raised.push({ why, credential: o.credential || "none" }); }
            return b;
          }, { fallback: null });
          ok = r?.ok === true;
          if (ok && exists(r.body)) { held = structuredClone(r.body); heldAt = Date.now(); }
        }
      } catch { ok = false; }
      if (!ok) {
        for (const [k, o] of batch) if (!pending.has(k) && pending.size < PENDING_MAX) pending.set(k, o);
        if (!retry) { retry = setTimeout(() => { retry = null; void flushOperatorSignInWatch(); }, RETRY_MS); retry.unref?.(); }
        return;
      }
      for (const e of raised) console.warn(`[operator-sign-in] unexpected use of an operator credential: ${e.why} (${e.credential}); read /__operator/access-record.json`);
      if (raised.length) void sendOperatorNotice();
    }
  })().finally(() => { running = null; });
  return running;
}

/** Read what another container raised. Never rejects. */
export async function refreshOperatorSignInWatch(now = Date.now()) {
  try {
    if (running) await running;
    if (!(held && now - heldAt < REFRESH_MS)) {
      const r = await docOf().read({ quiet: true });
      if (r?.ok) { held = exists(r.body) ? structuredClone(r.body) : { credentials: {}, events: [] }; heldAt = now; }
    }
    void sendOperatorNotice(now);
  } catch { /* the last reading stands */ }
}

/** The word: ok, unexpected (an event in the last 24 hours) or unknown (never read). */
export function operatorSignInStatus(now = Date.now()) {
  if (!held) return { status: "unknown" };
  return { status: held.events.some((e) => e.why !== BURST && now - e.at < HOLD_MS) ? "unexpected" : "ok" };
}

/** The events kept, newest first, for the operator. */
export function operatorSignInEvents() {
  return (held?.events || []).slice().reverse().map((e) => ({ ...e, at: new Date(e.at).toISOString() }));
}

/** Tests: forget this process's copy. */
export function _resetOperatorSignInWatchForTests() { doc = null; held = null; heldAt = 0; pending = new Map(); running = null; if (retry) clearTimeout(retry); retry = null; }
/** Tests: open the store again, keeping what is waiting. */
export function _reopenOperatorSignInWatchForTests() { doc = null; }
/** Tests: stand in for the mail. */
export function _setOperatorNoticeForTests(n) { notice = n; mailing = null; }
