// Free email alerts - the lead magnet on the free report pages.
//
// A visitor on /reports/insider/NVDA (or a sample report) leaves an email and
// we watch that one target with the SAME free daily probe the paid monitors
// use, then email them when something changes - with the report to buy and the
// monitor to subscribe to in the same message. No card, no account.
//
// Rules, each enforced in code:
//   - DOUBLE OPT-IN: nothing is watched and nothing but the confirmation is
//     sent until the address clicks a signed link. A form on a public page can
//     be pointed at a stranger; the confirmation is the consent record.
//   - Every email carries an unsubscribe link signed with the server secret
//     (and List-Unsubscribe where the provider takes headers); one click ends it.
//   - At most one change email per alert per day; no email when nothing changed;
//     a probe failure never emails and backs off.
//   - Bounded: per-address alert cap, total-store cap, per-tick probe cap,
//     signup rate limit at the route. Probes are the free ones (EDGAR, openFDA,
//     DNS) - no LLM, no paid upstream, ever.
//   - The store keeps the address (it has to send), the target and timestamps.
//     Operator surfaces report counts only.
import { dataRoot } from "./data-root.js";
import { monitorSalesEnabled } from "./wind-down.js";
import { createHmac, randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { mailboxKey } from "./mailbox-key.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { trackStoreReady, leased, leaseStillHeld } from "./state-db.js";
import { headerText, escapeHtml } from "./email-text.js";

export const ALERT_KINDS = Object.freeze({
  insider: { product: "insider-monitor", family: "insider", noun: "insider filings", cta: (t) => `Email me when ${t} insiders file a Form 4`, subject: (t, n) => `${n} new Form 4 filing${n === 1 ? "" : "s"} for ${t}`, what: (t) => `Form 4 insider filings against ${t}` },
  filing: { product: "filing-monitor", family: "dossier", noun: "SEC filings", cta: (t) => `Email me when ${t} files a 10-K, 10-Q or 8-K`, subject: (t, n) => `${n} new SEC filing${n === 1 ? "" : "s"} from ${t}`, what: (t) => `10-K, 10-Q and 8-K filings from ${t}` },
  fund: { product: "fund-monitor", family: "fund", noun: "13F filings", cta: (t) => `Email me when ${t} files a new 13F`, subject: (t) => `New 13F filing from ${t}`, what: (t) => `13F holdings filings from ${t}` },
  domain: { product: "domain-monitor", family: null, noun: "security changes", cta: (t) => `Email me when ${t}'s security posture changes`, subject: (t) => `Security posture change on ${t}`, what: (t) => `email authentication, TLS and header changes on ${t}` },
  recall: { product: "recall-monitor", family: null, noun: "recalls", cta: (t) => `Email me when a new recall names ${t}`, subject: (t, n) => `${n} new FDA recall${n === 1 ? "" : "s"} naming ${t}`, what: (t) => `FDA recalls naming ${t}` },
});

const DAY = 24 * 60 * 60_000;
const EMAIL_RE = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/;
const MAX_EMAIL = 320;
const MAX_TARGET = 200;
export const MAX_PER_EMAIL = 5;       // active + pending alerts one address may hold
export const MAX_STORE = 5000;        // total records (a public form must have a ceiling)
export const CHECK_MS = DAY;          // one free probe per alert per day
export const NOTIFY_MIN_GAP_MS = DAY; // never two change emails in a day
export const PENDING_TTL_MS = 3 * DAY; // an unconfirmed signup is forgotten
export const MAX_FAILURES = 5;        // then the alert pauses until a probe succeeds
export const TICK_PROBE_CAP = 200;    // per tick

const esc = escapeHtml;
// Header and stored text: every control character becomes a space (email.js).
const hdr = (s, n = 120) => headerText(s, n);

export function defaultStorePath() {
  return join(dataRoot(), "free-alerts.json");
}

/**
 * @param {object} deps
 * @param {Record<string,(target:string)=>Promise<{ids:string[], items?:{label:string,url?:string}[]}>>} deps.probes
 *   per-kind free probe returning the CURRENT id set (accessions, recall numbers,
 *   a fingerprint) - the diff against the stored baseline is the alert.
 * @param {Record<string,(t:string)=>string|Promise<string>>} deps.validators per-kind target canonicalizer (throws buyerSafe 4xx)
 * @param {(m:{to:string,subject:string,html:string,text:string,headers?:object})=>Promise<boolean>} deps.sendEmail
 * @param {string} deps.secret HMAC key for confirm/unsubscribe links; without it signup is disabled
 */
export function createFreeAlerts({ storePath = defaultStorePath(), probes = {}, validators = {}, sendEmail, secret = "", baseUrl = "https://agent402.tools", now = () => Date.now(), log = console.log, onEvent = null } = {}) {
  // The store is one JSON document: on the volume as a file, in the state
  // database when one is configured (first load imports the file once).
  const doc = createJsonDocument({ file: storePath, log });
  const shape = (j) => (j && typeof j === "object" && j.alerts ? j : { alerts: {} });
  // With the database two containers can hold this store at once (a deploy's
  // overlap): each re-reads the row before a signup and at the start of every
  // tick, and every change is a versioned read-modify-write of the records it
  // touches, applied to the fresh row, never a whole-body put of a copy that
  // may be stale. The change email is claimed in the row before it is sent.
  const PG = doc.backend === "pg";
  let store = shape(doc.loadSync(null));
  const ready = trackStoreReady(PG ? doc.load(null).then((j) => { store = shape(j); refreshedAt = Date.now(); }) : Promise.resolve());
  function persist() {
    void doc.save(store).then((stored) => { if (!stored) log(`[free-alerts] persist failed: ${String(doc.lastError || "").slice(0, 120)}`); });
  }
  const pending = new Set();
  let refreshedAt = 0, refreshing = null;
  /** Database mode: apply `change(alerts)` to the row and adopt the fresh row. */
  function write(change) {
    const p = doc.update((b) => { const body = shape(b); return change(body.alerts) === SKIP_UPDATE ? SKIP_UPDATE : body; }, { fallback: { alerts: {} } })
      .then((r) => { if (r.ok) store = shape(r.body); else log(`[free-alerts] write failed: ${String(r.error || "").slice(0, 120)}`); return r; });
    pending.add(p); p.finally(() => pending.delete(p));
    return p;
  }
  /** Change the local copy, then the row (database) or the file. Resolves the row write's result. */
  function apply(change) {
    change(store.alerts);
    if (PG) return write(change);
    persist();
    return Promise.resolve({ ok: true, changed: true });
  }
  /** Re-read the row (database mode). False when it could not be read. */
  async function refresh() {
    if (!PG) return true;
    const r = await doc.read();
    if (!r.ok) return false;
    store = shape(r.exists ? r.body : null); refreshedAt = Date.now();
    return true;
  }
  /** Sync callers: refresh in the background when the copy is older than 30 s (or now, on a miss). */
  function kick(force = false) {
    if (!PG || refreshing || (!force && Date.now() - refreshedAt < 30_000)) return;
    refreshing = refresh().catch(() => false).finally(() => { refreshing = null; });
  }
  const own = (alerts, id) => (Object.hasOwn(alerts, id) ? alerts[id] : null);
  let ticking = false;

  const emit = (step, extra = {}) => { try { onEvent?.({ step, ...extra }); } catch { /* telemetry never breaks a signup */ } };

  const sign = (id, purpose) => createHmac("sha256", secret).update(`${purpose}:${id}`).digest("base64url").slice(0, 32);
  const verify = (id, purpose, k) => {
    if (!secret || typeof k !== "string" || !id) return false;
    return secretEqual(sign(id, purpose), String(k));
  };
  const link = (id, purpose) => `${baseUrl}/alerts/${purpose}?id=${encodeURIComponent(id)}&k=${sign(id, purpose)}`;
  const enabled = () => Boolean(secret) && typeof sendEmail === "function";

  const bad = (msg, code = 400, retryAfter) => Object.assign(new Error(msg), { statusCode: code, buyerSafe: true, ...(retryAfter ? { retryAfter } : {}) });
  // ids come from query strings on public routes: shape-check and own-property
  // lookup only, so "__proto__" / "constructor" can never reach the store.
  const ID_RE = /^al_[A-Za-z0-9_-]{8,16}$/;
  const recOf = (id) => (typeof id === "string" && ID_RE.test(id) && Object.hasOwn(store.alerts, id) ? store.alerts[id] : null);
  const normEmail = (e) => String(e ?? "").trim().toLowerCase();

  /** Public signup. Always answers the same shape for an existing address
   *  (no enumeration); sends the confirmation email for a new or pending one. */
  async function signup({ email, kind, target, source = "" } = {}) {
    await ready;
    if (!enabled()) throw bad("Email alerts are not available on this server.", 503);
    const em = normEmail(email);
    if (!em || em.length > MAX_EMAIL || !EMAIL_RE.test(em)) throw bad("Enter a valid email address.");
    const def = ALERT_KINDS[kind];
    if (!def) throw bad("Unknown alert kind.");
    const raw = String(target ?? "").trim();
    if (!raw || raw.length > MAX_TARGET) throw bad("Enter what to watch.");
    const validate = validators[kind];
    let canon = raw;
    if (typeof validate === "function") {
      try { canon = String(await validate(raw)); }
      catch (e) { if (e?.buyerSafe) throw bad(String(e.message).slice(0, 160), e.statusCode || 400, e.retryAfter); throw bad("We could not validate that target. Check it and try again."); }
    }
    // The target is printed in the confirmation subject; a recall target that
    // reads as a host name is refused rather than mailed.
    if (kind === "recall" && hostnameShapedToken(canon)) throw bad("Enter a drug, food, brand or device name, not a web address; put a space after a period in a name (St. Ives).");
    if (PG && !(await refresh())) throw bad("Alerts are unavailable right now. Please try again in a few minutes.", 503);
    sweep();
    // The cap counts one inbox however it is spelled ("+tag", Gmail dots:
    // src/mailbox-key.js); a repeat is the same address as typed.
    const box = mailboxKey(em);
    const live = (a) => a.status === "active" || a.status === "pending";
    const mine = Object.values(store.alerts).filter((a) => live(a) && mailboxKey(a.email) === box);
    const dup = mine.find((a) => a.email === em && a.kind === kind && a.target === canon);
    if (dup) {
      // A lost confirmation is the common case; a stranger's address hammered
      // through this form is the abuse case. Resend at most every 10 minutes
      // and at most 3 times per pending record (then the record waits for its
      // TTL); the route adds a per-address limiter on top of the per-IP one.
      if (dup.status === "pending") {
        const sends = dup.confirmSends || 0;
        if (sends < 3 && (!dup.confirmSentAt || now() - dup.confirmSentAt >= 10 * 60_000)) {
          if (await sendConfirm(dup)) { const at = now(); void apply((al) => { const x = own(al, dup.id); if (!x) return SKIP_UPDATE; x.confirmSends = (x.confirmSends || 0) + 1; x.confirmSentAt = at; }); }
        }
      }
      return { ok: true, status: dup.status, kind, target: canon };
    }
    if (mine.length >= MAX_PER_EMAIL) throw bad(`That inbox already has ${MAX_PER_EMAIL} alerts (spellings of one address, such as a +tag, count together). Unsubscribe from one first, or subscribe to a monitor for unlimited targets.`, 409); // a cap that lifts only when an alert is removed: a conflict, not a rate limit (no Retry-After)
    if (Object.keys(store.alerts).length >= MAX_STORE) throw bad("Alerts are full right now. Please try again later.", 503);
    const id = `al_${randomBytes(9).toString("base64url")}`;
    const rec = { id, email: em, kind, target: canon, product: def.product, source: hdr(source, 80), status: "pending", createdAt: now(), baseline: null, lastCheckAt: null, lastNotifiedAt: null, notified: 0, failures: 0 };
    const stored = await apply((al) => { if (Object.hasOwn(al, id)) return SKIP_UPDATE; al[id] = { ...rec }; });
    // Database mode: a record that could not be stored is not mailed (its
    // confirm link would point at nothing).
    if (!stored.ok) { delete store.alerts[id]; throw bad("Alerts are unavailable right now. Please try again in a few minutes.", 503); }
    emit("alert_signup", { kind });
    // No confirmation email = no alert: a record nobody can confirm would sit
    // pending until the sweep, and the visitor would wait for mail that never
    // comes. Tell them now, keep nothing.
    if (!(await sendConfirm(rec))) { await apply((al) => { if (!Object.hasOwn(al, id)) return SKIP_UPDATE; delete al[id]; }); throw bad("We could not send the confirmation email right now. Please try again in a few minutes.", 503); }
    const sentAt = now();
    await apply((al) => { const x = own(al, id); if (!x) return SKIP_UPDATE; x.confirmSends = 1; x.confirmSentAt = sentAt; });
    return { ok: true, status: "pending", kind, target: canon };
  }

  async function sendConfirm(rec) {
    const def = ALERT_KINDS[rec.kind];
    const url = link(rec.id, "confirm");
    const subject = `Confirm your ${def.noun} alert for ${rec.target}`;
    const text = `Confirm to start receiving email when there are new ${def.what(rec.target)}:\n\n${url}\n\nOne email per day at most, only when something changes. If you did not ask for this, ignore it and nothing will be sent.`;
    const html = shell(`<h2 style="margin:0 0 10px;font-size:17px;">Confirm your alert</h2>
<p>Click to start receiving email when there are new ${esc(def.what(rec.target))}.</p>
<p style="margin:18px 0;"><a href="${esc(url)}" style="background:#0F5E43;color:#fff;text-decoration:none;padding:12px 18px;border-radius:999px;display:inline-block;">Confirm alerts for ${esc(rec.target)}</a></p>
<p style="color:#626970;font-size:13px;">One email per day at most, only when something changes. If you did not ask for this, ignore it and nothing will be sent.</p>`);
    return sendEmail({ to: rec.email, subject: hdr(subject), html, text });
  }

  // Each link step returns its answer and the row write it started (null when
  // none). The sync methods leave the write in the background; the async ones
  // (the routes) wait for it, so a write that cannot land is answered as
  // "unavailable" instead of ok.
  function confirmStep(id, k) {
    kick();
    const rec = recOf(id);
    if (!rec && PG && ID_RE.test(String(id)) && verify(id, "confirm", k)) kick(true); // made on the other container: read the row again
    if (!rec || !verify(id, "confirm", k)) return { out: { ok: false, reason: "invalid" }, p: null };
    if (rec.status === "unsubscribed") return { out: { ok: false, reason: "unsubscribed" }, p: null };
    let p = null;
    if (rec.status !== "active") {
      const at = now();
      p = apply((al) => { const x = own(al, id); if (!x || x.status === "active" || x.status === "unsubscribed") return SKIP_UPDATE; x.status = "active"; x.confirmedAt = at; });
      emit("alert_confirmed", { kind: rec.kind });
    }
    return { out: { ok: true, kind: rec.kind, target: rec.target, product: rec.product }, p };
  }
  function confirm(id, k) { return confirmStep(id, k).out; }

  function unsubscribeStep(id, k) {
    kick();
    const at = now();
    const drop = (al) => { const x = own(al, id); if (!x || x.status === "unsubscribed") return SKIP_UPDATE; x.status = "unsubscribed"; x.unsubscribedAt = at; x.email = null; };
    const rec = recOf(id);
    // Database mode: a signed link for a record this container has not read
    // yet (made on the other one) still unsubscribes, on the row.
    if (!rec && PG && ID_RE.test(String(id)) && verify(id, "unsubscribe", k)) return { out: { ok: true, kind: null, target: "this alert" }, p: write(drop) };
    if (!rec || !verify(id, "unsubscribe", k)) return { out: { ok: false, reason: "invalid" }, p: null };
    // The address is dropped with the consent: nothing is left to email, and
    // nothing rides the next backup. The target stays for the counts.
    let p = null;
    if (rec.status !== "unsubscribed") { p = apply(drop); emit("alert_unsubscribed", { kind: rec.kind }); }
    else if (PG) p = write(drop); // the row may not have it yet
    return { out: { ok: true, kind: rec.kind, target: rec.target }, p };
  }
  function unsubscribe(id, k) { return unsubscribeStep(id, k).out; }

  /** Forget unconfirmed signups past their TTL. */
  function sweep() {
    const t = now();
    const drop = (al) => { let changed = false; for (const [id, a] of Object.entries(al)) if (a.status === "pending" && t - a.createdAt > PENDING_TTL_MS) { delete al[id]; changed = true; } return changed ? undefined : SKIP_UPDATE; };
    if (Object.values(store.alerts).some((a) => a.status === "pending" && t - a.createdAt > PENDING_TTL_MS)) void apply(drop);
  }

  /** One pass: probe every active alert that is due, email on NEW ids only. */
  // Under a lease: two containers (a deploy's overlap, a second replica)
  // never run this tick at once; without a database it is the plain tick.
  const tick = leased("free-alerts-tick", { ttlMs: 900000, log: log }, tickUnleased);
  async function tickUnleased({ limit = TICK_PROBE_CAP, force = false } = {}) {
    await ready;
    if (ticking) return { skipped: "ticking" };
    ticking = true;
    const out = { checked: 0, baselined: 0, notified: 0, unchanged: 0, failed: 0, skipped: 0 };
    try {
      // Database mode: start from the row as it is now (signups, confirms and
      // unsubscribes the other container took since this one last read it).
      if (!(await refresh())) return { skipped: "store-unreadable" };
      sweep();
      const due = Object.values(store.alerts).filter((a) => a.status === "active" && (force || !a.lastCheckAt || now() - a.lastCheckAt >= CHECK_MS)).slice(0, limit);
      for (const a of due) {
        const probe = probes[a.kind];
        if (typeof probe !== "function") { out.skipped++; continue; }
        // Back-off: after MAX_FAILURES consecutive failures wait a day per failure.
        if (!force && a.failures >= MAX_FAILURES && a.lastCheckAt && now() - a.lastCheckAt < DAY * Math.min(a.failures, 7)) { out.skipped++; continue; }
        out.checked++;
        let r;
        try { r = await probe(a.target); }
        catch (e) {
          const at = now(), why = String(e?.message || e).slice(0, 120);
          if (PG) await write((al) => { const x = own(al, a.id); if (!x) return SKIP_UPDATE; x.failures = (x.failures || 0) + 1; x.lastCheckAt = at; x.lastError = why; });
          else { a.failures++; a.lastCheckAt = at; a.lastError = why; }
          out.failed++; continue;
        }
        const ids = Array.isArray(r?.ids) ? r.ids.map(String) : [];
        const version = String(probe.version || "");
        if (PG) { if ((await tickRow(a, ids, version, r, out)) === "lost") break; continue; }
        a.lastCheckAt = now(); a.failures = 0; a.lastError = null;
        // A missing baseline, or one taken by a probe whose id space has since
        // changed, is (re)set silently: comparing across versions would mail
        // ids that are only "new" because the probe changed.
        if (!Array.isArray(a.baseline) || String(a.baselineVersion || "") !== version) { a.baseline = ids; a.baselineVersion = version; out.baselined++; continue; }
        const seen = new Set(a.baseline);
        const fresh = ids.filter((x) => !seen.has(x));
        if (!fresh.length) { out.unchanged++; continue; }
        if (a.lastNotifiedAt && now() - a.lastNotifiedAt < NOTIFY_MIN_GAP_MS) { out.skipped++; continue; } // keep the baseline: tomorrow's email carries it
        const sent = await sendChange(a, fresh, r);
        if (sent) { a.baseline = ids; a.baselineVersion = version; a.lastNotifiedAt = now(); a.notified++; out.notified++; emit("alert_sent", { kind: a.kind }); }
        else { out.failed++; }
      }
      if (!PG) persist();
    } finally { ticking = false; }
    return out;
  }

  /**
   * Database mode, one probed alert: the decision is made on the row's copy
   * (an unsubscribe or a send the other container made since the tick began
   * is seen), and a change email is claimed in the row first: the claim
   * moves lastNotifiedAt and the baseline in one versioned write, so of two
   * containers exactly one sends. A failed send puts the previous values back.
   */
  async function tickRow(a, ids, version, r, out) {
    const at = now();
    let verdict = "unchanged", fresh = [], prev = null, mine = null;
    const res = await write((al) => {
      const x = own(al, a.id);
      verdict = "gone"; fresh = []; prev = null; mine = null;
      if (!x || x.status !== "active" || !x.email) return SKIP_UPDATE;
      x.lastCheckAt = at; x.failures = 0; x.lastError = null;
      if (!Array.isArray(x.baseline) || String(x.baselineVersion || "") !== version) { x.baseline = ids; x.baselineVersion = version; verdict = "baselined"; return undefined; }
      const seen = new Set(x.baseline);
      fresh = ids.filter((y) => !seen.has(y));
      if (!fresh.length) { verdict = "unchanged"; return undefined; }
      if (x.lastNotifiedAt && at - x.lastNotifiedAt < NOTIFY_MIN_GAP_MS) { verdict = "gap"; return undefined; }
      prev = { baseline: x.baseline, baselineVersion: x.baselineVersion, lastNotifiedAt: x.lastNotifiedAt ?? null, notified: x.notified || 0 };
      x.baseline = ids; x.baselineVersion = version; x.lastNotifiedAt = at; x.notified = (x.notified || 0) + 1;
      mine = { ...x }; verdict = "send";
      return undefined;
    });
    if (!res.ok) { out.failed++; return false; }
    if (verdict === "gone") { out.skipped++; return false; }
    if (verdict === "baselined") { out.baselined++; return false; }
    if (verdict === "unchanged") { out.unchanged++; return false; }
    if (verdict === "gap") { out.skipped++; return false; }
    // Fencing: a tick whose lease was lost puts the claim back and stops
    // before the send (another container may be running the tick now).
    if (!leaseStillHeld("free-alerts-tick")) {
      await write((al) => { const x = own(al, a.id); if (!x || x.lastNotifiedAt !== at) return SKIP_UPDATE; Object.assign(x, prev); });
      out.lost = true;
      return "lost";
    }
    const sent = await sendChange(mine, fresh, r);
    if (sent) { out.notified++; emit("alert_sent", { kind: mine.kind }); return true; }
    await write((al) => { const x = own(al, a.id); if (!x || x.lastNotifiedAt !== at) return SKIP_UPDATE; Object.assign(x, prev); });
    out.failed++;
    return false;
  }

  async function sendChange(a, fresh, r) {
    const def = ALERT_KINDS[a.kind];
    const n = fresh.length;
    const subject = def.subject(a.target, n);
    const items = (Array.isArray(r?.items) ? r.items : []).filter((it) => fresh.includes(String(it.id ?? ""))).slice(0, 8);
    const reportUrl = def.family ? `${baseUrl}/reports/${def.family}/${encodeURIComponent(a.target)}` : `${baseUrl}/reports`;
    // Winding down (src/wind-down.js): the email offers no monitor.
    const monitorUrl = monitorSalesEnabled() ? `${baseUrl}/monitors?product=${encodeURIComponent(a.product)}&target=${encodeURIComponent(a.target)}` : null;
    const unsub = link(a.id, "unsubscribe");
    const lines = items.map((it) => `- ${it.label}${it.url ? ` ${it.url}` : ""}`).join("\n");
    const text = `${subject}.\n\n${lines ? lines + "\n\n" : ""}Read the free page and get the full report: ${reportUrl}\n${monitorUrl ? `Have this re-run and emailed automatically: ${monitorUrl}\n` : ""}\nYou asked for this alert on agent402.tools. Unsubscribe: ${unsub}`;
    const html = shell(`<h2 style="margin:0 0 10px;font-size:17px;">${esc(subject)}</h2>
${items.length ? `<ul style="padding-left:18px;margin:0 0 14px;">${items.map((it) => `<li>${it.url && /^https:\/\//.test(it.url) ? `<a href="${esc(it.url)}" style="color:#0F5E43;">${esc(it.label)}</a>` : esc(it.label)}</li>`).join("")}</ul>` : ""}
<p style="margin:18px 0 8px;"><a href="${esc(reportUrl)}" style="background:#0F5E43;color:#fff;text-decoration:none;padding:12px 18px;border-radius:999px;display:inline-block;">Read the free page and get the full report</a></p>
${monitorUrl ? `<p style="margin:0 0 18px;font-size:14px;">Or have it re-run and emailed automatically: <a href="${esc(monitorUrl)}" style="color:#0F5E43;">subscribe to the monitor</a>.</p>` : ""}
<p style="color:#626970;font-size:12px;">You asked for this alert on agent402.tools. <a href="${esc(unsub)}" style="color:#626970;">Unsubscribe</a>.</p>`);
    return sendEmail({ to: a.email, subject: hdr(subject), html, text, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
  }

  function shell(inner) {
    return `<div style="font-family:system-ui,-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#111315;max-width:520px;">
<div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#626970;margin-bottom:14px;">agent402 · free alert</div>
${inner}
</div>`;
  }

  /** Counts only - never addresses. */
  function stats() {
    kick();
    const by = { pending: 0, active: 0, unsubscribed: 0 };
    const byKind = {};
    let notified = 0;
    for (const a of Object.values(store.alerts)) { by[a.status] = (by[a.status] || 0) + 1; byKind[a.kind] = (byKind[a.kind] || 0) + (a.status === "active" ? 1 : 0); notified += a.notified || 0; }
    return { total: Object.keys(store.alerts).length, ...by, activeByKind: byKind, emailsSent: notified, enabled: enabled(), storePath };
  }

  // The link routes' async form: with the database a record the other
  // container made since this one last read the row is read first.
  // The routes: database mode reads the row on a miss, waits for the row
  // write, and answers from the row (a confirm for a record the other
  // container unsubscribed answers "unsubscribed").
  async function confirmAsync(id, k) {
    if (PG && typeof id === "string" && !recOf(id)) await refresh().catch(() => false);
    const { out, p } = confirmStep(id, k);
    if (!PG || !out.ok) return out;
    const r = await (p || write(() => SKIP_UPDATE));
    if (!r.ok) return { ok: false, reason: "unavailable" };
    const x = own(shape(r.body).alerts, id);
    if (!x) return { ok: false, reason: "invalid" };
    if (x.status === "unsubscribed") return { ok: false, reason: "unsubscribed" };
    return out;
  }
  async function unsubscribeAsync(id, k) {
    if (PG && typeof id === "string" && !recOf(id)) await refresh().catch(() => false);
    const { out, p } = unsubscribeStep(id, k);
    if (!PG || !out.ok || !p) return out;
    return (await p).ok ? out : { ok: false, reason: "unavailable" };
  }

  let timer = null;
  function start({ intervalMs = 6 * 60 * 60_000, firstMs = 5 * 60_000 } = {}) {
    if (timer || !enabled()) return false;
    const run = () => tick().then((r) => { if (r.checked) log(`[free-alerts] tick ${JSON.stringify(r)}`); }).catch((e) => log(`[free-alerts] tick failed: ${String(e?.message || e).slice(0, 120)}`));
    timer = setInterval(run, intervalMs); timer.unref?.();
    const first = setTimeout(run, firstMs); first.unref?.();
    return true;
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  /** An unsubscribe link's signature verifies (nothing is read or written). */
  const unsubscribeLinkOk = (id, k) => typeof id === "string" && ID_RE.test(id) && verify(id, "unsubscribe", k);
  return { confirmAsync, unsubscribeAsync, unsubscribeLinkOk, signup, confirm, unsubscribe, tick, stats, start, stop, enabled, sign, ready: () => ready, flush: async () => { while (pending.size) await Promise.allSettled([...pending]); await doc.flush(); }, refresh, _store: () => store };
}

/** The signup form for a page. CSP: behavior lives in /js/alert-signup.js. */
export function alertFormHtml({ kind, target, source = "" } = {}) {
  const def = ALERT_KINDS[kind];
  if (!def || !target) return "";
  const fid = `al-${kind}-${String(target).replace(/[^a-z0-9]/gi, "").slice(0, 24)}`;
  return `<form class="al-form" data-kind="${esc(kind)}" data-target="${esc(target)}" data-source="${esc(source)}" style="margin:22px 0 6px;padding:16px 18px;border:1px solid var(--hairline);border-radius:4px;background:var(--card);">
  <div style="font-family:var(--font-mono);font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);margin-bottom:8px;">free alert</div>
  <label for="${fid}" style="display:block;font-weight:600;margin:0 0 10px;">${esc(def.cta(target))}</label>
  <div style="display:flex;gap:8px;flex-wrap:wrap;">
    <input id="${fid}" class="field al-email" type="email" required autocomplete="email" placeholder="you@example.com" style="flex:1 1 220px;" aria-label="Email address">
    <div aria-hidden="true" style="position:absolute;left:-9999px;"><label>Leave this field empty <input class="al-hp" name="website" tabindex="-1" autocomplete="off" style="height:28px;"></label></div>
    <button class="btn btn-secondary al-submit" type="submit">Email me</button>
  </div>
  <div class="al-msg" role="status" style="font-size:13px;color:var(--muted);margin-top:8px;"></div>
  <p style="font-size:12px;color:var(--faint);margin:8px 0 0;">Free. One email a day at most, only when something changes. Confirm by email first; unsubscribe with one click. <a href="/privacy" style="color:var(--faint);">Privacy</a>.</p>
</form>`;
}

/** True when some whitespace-separated token of `text` is shaped like a host
 *  name (dot-separated labels ending in a 2+ letter label), which a mail
 *  client would turn into a link in a subject line. A recall target names a
 *  product, never a web address. */
export function hostnameShapedToken(text) {
  return String(text ?? "").split(/\s+/).some((tok) => /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)*\.\p{L}{2,}\.?$/u.test(tok.replace(/^[(,'&]+|[),'&]+$/g, "")));
}

/** Which alert kind a report kind maps to (the sample and delivery pages). */
export const ALERT_KIND_FOR_REPORT_KIND = Object.freeze({ insider: "insider", dossier: "filing", filing: "filing", ticker: "insider", fund: "fund", domain: "domain", recall: "recall" });
