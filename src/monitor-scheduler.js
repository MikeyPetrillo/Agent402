// monitor-scheduler - the fulfillment half of the recurring engine. Turns an ACTIVE
// monitoring subscription (src/stripe-subscriptions.js) into delivered reports:
// a welcome report on first sight, a cheap free re-check on a cadence, a paid
// full re-run only when the cadence says so or something actually CHANGED, and
// an email with a durable report link each time one is produced.
//
// Per kind:
// - domain  (domain-monitor): full graded audit on first sight and every
//   DOMAIN_FULL_MS (30d). Every DOMAIN_CHECK_MS (24h) a FREE re-probe (probeDomain: the same
//   function the paid handler grades with, no LLM) whose fingerprint is compared
//   to the last one; a change (grade, SPF/DMARC/DKIM/MX, header set, TLS issuer
//   or renewal) or a certificate inside TLS_ALERT_DAYS triggers a full re-run +
//   an alert email. A flapping domain is bounded by MIN_FULL_GAP_MS (one paid
//   re-run per 12h); a TLS-expiry alert is sent once per certificate.
// - fund    (fund-monitor): resolve the manager once, then every FUND_CHECK_MS read
//   the latest 13F-HR accession (one small EDGAR JSON read); a NEW accession
//   triggers the full report + a "new filing" email. First sight = welcome
//   report. The accession only advances after a SUCCESSFUL report, so a failed
//   run is retried (with backoff) against the same filing.
//
// Cost bounds: MAX_FULL_PER_TICK paid reports per tick (the rest wait for the
// next tick, logged), per-sub exponential backoff on failure (1h doubling to
// 24h, never an email on failure), 12 retained reports per sub.
// Multi-replica: one tick runs at a time via a lock in the shared /data store
// (owner + timestamp, stale after LOCK_STALE_MS); a second replica's tick sees
// the lock and skips - it is not an error.
// Nothing here charges the subscriber: billing is Stripe's recurring invoice;
// this is fulfillment only. Rollout: mounts only when subscriptions are enabled;
// MONITOR_SCHEDULER=off disables the timer (manual runs still work).
import { dataRoot } from "./data-root.js";
import { existsSync } from "node:fs";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { trackStoreReady, withLease } from "./state-db.js";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { MONITOR_PRODUCTS_ALL as MONITOR_PRODUCTS } from "./stripe-subscriptions.js";
import { rugcheckEnabled } from "./rugcheck-switch.js";

const HOUR = 3600_000, DAY = 24 * HOUR;
export const DOMAIN_CHECK_MS = DAY;
export const DOMAIN_FULL_MS = 30 * DAY;
export const FUND_CHECK_MS = DAY;
export const RECALL_CHECK_MS = DAY;
export const TOKEN_CHECK_MS = DAY;
export const FILING_CHECK_MS = DAY;
export const INSIDER_CHECK_MS = DAY;
export const WEATHER_CHECK_MS = DAY;
export const IPO_DIGEST_MS = 7 * DAY;
export const MIN_FULL_GAP_MS = 12 * HOUR;
export const TLS_ALERT_DAYS = 14;
export const MAX_FULL_PER_TICK = 10;
export const MAX_BACKOFF_MS = DAY;
export const LOCK_STALE_MS = 20 * 60_000;
export const TICK_MS = 10 * 60_000;
export const RESEARCH_RERUN_MS = 7 * DAY; // a saved question is re-researched weekly (the 30-day cap bounds a 5-week month)
export const MAX_FULL_PER_SUB_30D = 4;   // welcome + scheduled + up to 4 change runs; beyond = alert-only.
// Bounds a monthly subscription against its own MEASURED upstream per report,
// net of card fees. The tier's own `maxUpstreamUsd` is a circuit breaker that downgrades the synthesis model, not
// the normal cost; a run that hit it every time would still be capped here at 4.
// Database mode: how long a paid run's claim on its subscription holds. A run
// that outlives it (or a container that died mid-run) lets the next holder run
// the subscription again; a claim never blocks longer than this.
export const RUN_CLAIM_TTL_MS = 2 * HOUR;
export const PERMANENT_FAIL_NOTICE_AT = 5; // consecutive failures before the subscriber is told (once)
const REPORTS_PER_SUB = 12;
// The run log is kept by age, not by count: the 30-day paid cap counts paid
// runs in it, so every run inside the window must stay (a count-trimmed log
// let alert-only runs push paid ones out, and the cap under-counted). Past
// the window it is dropped; inside it, only the oldest alert-only entries
// give way when there are more than MAX_ALERT_RUNS_KEPT of them.
export const RUN_LOG_MS = 31 * DAY;
export const MAX_ALERT_RUNS_KEPT = 60;
export function keepRuns(runs, nowMs) {
  const since = nowMs - RUN_LOG_MS;
  const out = (Array.isArray(runs) ? runs : []).filter((r) => r && typeof r === "object" && !(Date.parse(r.at) < since));
  let alerts = out.filter((r) => r.alertOnly).length;
  return alerts <= MAX_ALERT_RUNS_KEPT ? out : out.filter((r) => !(r.alertOnly && alerts-- > MAX_ALERT_RUNS_KEPT));
}

const STORE_PATH = () => join(dataRoot(), "monitor-runs.json");

const shapeStore = (j) => (j && typeof j === "object"
  ? { lock: j.lock || null, subs: j.subs || {}, reports: j.reports || {}, lastTickAt: j.lastTickAt || null, lastTick: j.lastTick || null }
  : { lock: null, subs: {}, reports: {}, lastTickAt: null, lastTick: null });
// When a run was last made for one subscription's state: its newest run, or
// its newest check or full report.
function lastActivity(st) {
  if (!st || typeof st !== "object") return -Infinity;
  const runs = Array.isArray(st.runs) ? st.runs : [];
  const t = [Date.parse(runs[runs.length - 1]?.at || ""), Number(st.lastFullAt), Number(st.lastCheckAt)].filter(Number.isFinite);
  return t.length ? Math.max(...t) : -Infinity;
}
/** Per subscription, the copy that ran last wins (the row on a tie). */
export function mergeSubsByNewest(mine = {}, row = {}) {
  const out = { ...mine };
  for (const [id, st] of Object.entries(row || {})) {
    if (!Object.hasOwn(out, id) || lastActivity(st) >= lastActivity(out[id])) out[id] = st;
  }
  return out;
}
// The lease that keeps two schedulers (two replicas, or the old and the new
// container during a deploy) from running the same tick. On the volume it is
// the `lock` field inside the store file; in the state database it is a row
// in the leases table, so it holds across containers that share nothing else.
const newReportId = () => randomBytes(16).toString("base64url");
const errMsg = (e) => String(e?.message || e).replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]").slice(0, 200);

// Target -> handler input, by kind. A string is wrapped by the generate()
// pipeline's per-kind argOf (server.js _humanGenerate); an OBJECT passes
// through as the handler input, which is how the fund kind pins the resolved
// CIK rather than re-resolving a name every run.
function inputFor(kind, target, st) {
  if (kind === "fund") return st?.cik ? { cik: st.cik } : { manager: target };
  if (kind === "recall") return { query: target, allowEmpty: true }; // a welcome report may find nothing yet
  if (kind === "ipo") return { days: 7, keyword: target === "all" ? "" : target };
  if (kind === "insider") return { ticker: target, days: 90 };
  if (kind === "token") return { mint: target };
  if (kind === "weather") return { watch: target };
  if (kind === "filing") return { ticker: target, days: 30, allowEmpty: true, ...(st?.filingNew?.length ? { focus: st.filingNew } : {}) };
  return target;
}

// Human-readable diff between two domain signal snapshots (the alert body).
export function describeDomainChanges(prev, next) {
  const out = [];
  if (!prev || !next) return out;
  if (prev.grade !== next.grade || prev.composite !== next.composite) out.push(`Overall grade ${prev.grade} (${prev.composite}/100) -> ${next.grade} (${next.composite}/100)`);
  if (prev.spf !== next.spf) out.push(`SPF: ${prev.spf ?? "unassessed"} -> ${next.spf ?? "unassessed"}`);
  if (prev.dmarc !== next.dmarc) out.push(`DMARC: ${prev.dmarc ?? "unassessed"} -> ${next.dmarc ?? "unassessed"}`);
  if (JSON.stringify(prev.dkim) !== JSON.stringify(next.dkim)) out.push(`DKIM selectors: ${(prev.dkim || []).join(", ") || "none"} -> ${(next.dkim || []).join(", ") || "none"}`);
  if (prev.mx !== next.mx) out.push(`MX records: ${prev.mx ?? "?"} -> ${next.mx ?? "?"}`);
  if (JSON.stringify(prev.headers) !== JSON.stringify(next.headers)) {
    const a = new Set(prev.headers || []), b = new Set(next.headers || []);
    const added = [...b].filter((h) => !a.has(h)), removed = [...a].filter((h) => !b.has(h));
    out.push(`Security headers: ${added.length ? "added " + added.join(", ") : ""}${added.length && removed.length ? "; " : ""}${removed.length ? "removed " + removed.join(", ") : ""}`.trim());
  }
  if (prev.tls_issuer !== next.tls_issuer) out.push(`TLS issuer: ${prev.tls_issuer || "?"} -> ${next.tls_issuer || "?"}`);
  else if (prev.tls_valid_to !== next.tls_valid_to) out.push(`Certificate renewed (now valid to ${next.tls_valid_to || "?"})`);
  return out;
}

/**
 * @param {object} deps
 * @param {{listActive:(kind?:string)=>any[], get:(id:string)=>any}} deps.subs
 * @param {(kind:string, slug:string, input:string)=>Promise<object>} deps.generate  the real report pipeline (bundle)
 * @param {(domain:string, opts?:object)=>Promise<object>} deps.probeDomain          free domain probe + grade
 * @param {(input:string)=>string} deps.normDomain
 * @param {(a:{cik:string})=>Promise<object|null>} deps.latestFiling               latest 13F-HR identity
 * @param {(a:{cik?:string,name?:string,ticker?:string})=>Promise<{cik:string,name:string}>} deps.resolveManager
 * @param {(mail:object)=>Promise<boolean>} deps.notify                              sendMonitorEmail (best-effort)
 * @param {string} deps.baseUrl
 * @param {string} [deps.storePath]
 * @param {()=>number} [deps.now]
 * @param {string} [deps.ownerId]
 * @param {(s:string)=>void} [deps.log]
 * @param {(ms:number)=>Promise<void>} [deps.sleep]
 */
export function createMonitorScheduler({ subs, generate, probeDomain, normDomain, latestFiling, resolveManager, notify, baseUrl, storePath, now = () => Date.now(), ownerId, log = console.log, uptimeMs = () => process.uptime() * 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), manageUrlFor = () => `${baseUrl}/monitors`, billingFor = () => null, refreshStatus = null, probeRecalls = null, probeIpos = null, probeInsiderFilings = null, probeTokenBrief = null, describeTokenChanges = null, probeCompanyFilings = null, describeFilingChanges = null, probeWeatherWatch = null, termsNoticeDate = () => process.env.MONITOR_TERMS_NOTICE_DATE }) {
  const path = storePath || STORE_PATH();
  const doc = createJsonDocument({ file: path, log });
  const usePg = doc.backend === "pg";
  let store = shapeStore(doc.loadSync(null));
  const ready = trackStoreReady(usePg ? doc.load(null).then((j) => { store = shapeStore(j); }) : Promise.resolve());
  const me = ownerId || `${process.env.RAILWAY_REPLICA_ID || "local"}:${process.pid}:${randomBytes(3).toString("hex")}`;
  // Database mode: two containers can hold this store at once (a deploy's
  // overlap, a lease that lapsed mid-run). Saves never put the whole body:
  // they merge into the row the subscriptions this container touched (the
  // copy that ran last wins, the row's run claim is kept) and the reports it
  // added or pruned. On the volume the whole file is saved, as before.
  const touched = new Set(), addedReports = new Set(), prunedReports = new Set();
  let saving = null, saveAgain = false;
  let lastSaveOk = true; // whether the latest merge reached the row (touched is kept until one does)
  function mergeIntoRow(b) {
    const body = shapeStore(b);
    for (const id of touched) {
      const mine = Object.hasOwn(store.subs, id) ? store.subs[id] : null;
      if (!mine) continue;
      const theirs = Object.hasOwn(body.subs, id) ? body.subs[id] : null;
      // The other container delivered a report this copy has not seen, or ran it later: its record stands.
      if (theirs && (Number(theirs.lastFullAt || 0) > Number(mine.lastFullAt || 0) || lastActivity(theirs) > lastActivity(mine))) continue;
      const { runClaim: _local, ...m } = mine;
      body.subs[id] = theirs?.runClaim ? { ...m, runClaim: theirs.runClaim } : m;
    }
    for (const id of addedReports) if (Object.hasOwn(store.reports, id)) body.reports[id] = store.reports[id];
    for (const id of prunedReports) delete body.reports[id];
    body.lock = store.lock; body.lastTickAt = store.lastTickAt; body.lastTick = store.lastTick;
    return body;
  }
  function savePg() {
    if (saving) { saveAgain = true; return saving; }
    saving = (async () => {
      do {
        saveAgain = false;
        const added = [...addedReports], pruned = [...prunedReports];
        const r = await doc.update(mergeIntoRow, { fallback: shapeStore(null) });
        lastSaveOk = r.ok === true;
        if (r.ok) { for (const id of added) addedReports.delete(id); for (const id of pruned) prunedReports.delete(id); }
        else log(`[monitors] save failed: ${errMsg(r.error || doc.lastError || "")}; the touched subscriptions are kept for the next save`);
      } while (saveAgain);
    })().finally(() => { saving = null; });
    return saving;
  }
  const persist = () => { if (usePg) void savePg(); else void doc.save(store); };
  const stateOf = (subId) => { if (usePg) touched.add(subId); return (store.subs[subId] ||= { failures: 0, runs: [] }); };

  // Database mode: a paid run is claimed on its subscription's record in the
  // row first, a conditional write that succeeds only while no other live
  // claim exists and the row shows no report newer than the copy this run
  // decided from. Only the claimer generates. The claim is cleared when the
  // run's record is written (or the run fails).
  const claimLost = () => { const e = new Error("the subscription's run is claimed elsewhere or already ran"); e.leaseLost = true; return e; };
  async function claimRun(subId, st) {
    const token = randomBytes(8).toString("hex");
    let rowSt = null;
    const r = await doc.update((b) => {
      const body = shapeStore(b);
      const cur = Object.hasOwn(body.subs, subId) ? body.subs[subId] : null;
      rowSt = cur;
      if (cur?.runClaim && Number(cur.runClaim.until) > now()) return SKIP_UPDATE;
      if (cur && ((cur.lastReportId || null) !== (st.lastReportId || null) || Number(cur.lastFullAt || 0) > Number(st.lastFullAt || 0))) return SKIP_UPDATE;
      body.subs[subId] = { ...(cur || { failures: 0, runs: [] }), runClaim: { by: me, token, until: now() + RUN_CLAIM_TTL_MS } };
      return body;
    }, { fallback: shapeStore(null) });
    if (!r.ok) throw new Error(`could not claim the run: ${errMsg(r.error || doc.lastError || "")}`);
    if (r.changed) return token;
    // Not ours: take the row's copy, so no save of ours writes a stale one over it.
    if (rowSt) { const { runClaim: _c, ...copy } = rowSt; store.subs[subId] = copy; }
    return null;
  }
  async function endRun(subId, token, reportId = null) {
    const r = await doc.update((b) => {
      const body = shapeStore(b);
      const cur = Object.hasOwn(body.subs, subId) ? body.subs[subId] : null;
      const mine = Object.hasOwn(store.subs, subId) ? store.subs[subId] : null;
      const claim = cur?.runClaim && cur.runClaim.token !== token ? cur.runClaim : null;
      if (reportId && mine) {
        const { runClaim: _c, ...m } = mine;
        body.subs[subId] = claim ? { ...m, runClaim: claim } : m;
        if (Object.hasOwn(store.reports, reportId)) body.reports[reportId] = store.reports[reportId];
        for (const id of prunedReports) delete body.reports[id];
      } else if (cur?.runClaim?.token === token) {
        const { runClaim: _c, ...rest } = cur;
        body.subs[subId] = rest;
      } else return SKIP_UPDATE;
      return body;
    }, { fallback: shapeStore(null) });
    if (!r.ok) log(`[monitors] ${subId}: the run record could not be written yet (${errMsg(r.error || doc.lastError || "")}); the next save carries it`);
    else if (reportId) addedReports.delete(reportId);
  }

  // --- shared-store lock -----------------------------------------------------
  // With the state database the tick runs under withLease (see tick() below):
  // no fail-open, since a run pays for a report and emails it. On the volume
  // the lock is the {owner, at} field in the shared file, as before.
  async function acquireLock() {
    const disk = shapeStore(doc.loadSync(null));
    const l = disk.lock;
    if (l && l.owner !== me && now() - l.at < LOCK_STALE_MS) return false;
    // Disk is the freshest view: only a lock holder writes state, and we are
    // not one yet - so another replica's results win over our stale memory.
    store = { ...store, lock: { owner: me, at: now() }, subs: { ...store.subs, ...disk.subs }, reports: { ...store.reports, ...disk.reports } };
    persist();
    const check = shapeStore(doc.loadSync(null)).lock;
    return !!(check && check.owner === me);
  }
  async function renewLock() {
    if (store.lock?.owner !== me) return;
    store.lock.at = now();
    persist();
  }
  async function releaseLock() {
    if (store.lock?.owner !== me) return;
    store.lock = null;
    if (!usePg) { persist(); return; }
    // The tick's state lands before the lease goes: the next holder's read
    // must see this tick's runs.
    try { await savePg(); if (saveAgain || saving) await savePg(); await doc.flush(); } catch { lastSaveOk = false; /* logged */ }
    // Only a save that landed lets go of what it carried: after a failed one
    // the next save (the next tick's) merges these subscriptions again.
    if (lastSaveOk) touched.clear();
  }
  // The fencing check for the tick in progress: false once its lease is
  // lost, checked before each subscription and before each paid run.
  let fence = () => true;
  const leaseLost = () => { const e = new Error("the monitor lease was lost; stopping before a paid run"); e.leaseLost = true; return e; };

  // --- delivery ---------------------------------------------------------------
  function pruneReports(subId) {
    const mine = Object.entries(store.reports).filter(([, r]) => r.subId === subId).sort((a, b) => String(a[1].at).localeCompare(String(b[1].at)));
    while (mine.length > REPORTS_PER_SUB) { const [id] = mine.shift(); delete store.reports[id]; if (usePg) prunedReports.add(id); }
  }

  // Paid runs in the trailing 30 days (from the run log) - the per-sub cost cap.
  function fullsIn30d(st) {
    const since = now() - 30 * DAY;
    return (st.runs || []).filter((r) => !r.alertOnly && Date.parse(r.at) >= since).length;
  }
  const capReached = (st) => fullsIn30d(st) >= MAX_FULL_PER_SUB_30D;

  // Before spending on a paid run, ask Stripe whether this subscription is
  // STILL active (a cancellation or failed renewal the webhook has not
  // delivered must stop fulfillment). Unreadable -> proceed on the stored status.
  async function stillActive(rec) {
    if (typeof refreshStatus !== "function") return true;
    const st = await refreshStatus(rec.subId);
    return st == null || st === "active" || st === "trialing";
  }

  // What every email needs to say how this subscriber cancels: the rail
  // ("card" or "mpp"), and for a wallet subscriber its own status link and
  // cancel endpoint (it has no Stripe portal). A card subscriber with no
  // delivered report yet gets the page that emails a fresh manage link.
  function billingOf(rec, reportId) {
    let b = null;
    try { b = billingFor(rec.subId) || null; } catch { b = null; }
    const rail = b?.rail === "mpp" ? "mpp" : "card";
    // A keyed link that cannot be made never costs the subscriber the email:
    // it then carries the page that emails a manage link.
    let keyed = null;
    if (!b?.manageUrl && reportId) {
      try { keyed = manageUrlFor(reportId) || null; }
      catch (e) { keyed = null; log(`[monitors] manage link for a report could not be made: ${String(e?.message || e).slice(0, 120)}`); }
    }
    const manageUrl = b?.manageUrl || keyed || `${baseUrl}/monitors#manage`;
    // The latest paid period's signed receipt rides in every email, so the
    // first one after a renewal carries that renewal's receipt.
    const kept = Array.isArray(rec?.signedReceipts) ? rec.signedReceipts.filter((r) => r && typeof r.receipt === "string" && typeof r.statement === "string") : [];
    const last = kept[kept.length - 1];
    return { rail, manageUrl, ...(b?.cancelUrl ? { cancelUrl: b.cancelUrl } : {}), ...(last ? { signedReceipt: { receipt: last.receipt, statement: last.statement } } : {}) };
  }
  // The prices a promotion code set at checkout, as Stripe reported them.
  const promoOf = (rec) => ({
    ...(Number.isFinite(rec?.firstPeriodCents) ? { firstPeriodCents: rec.firstPeriodCents } : {}),
    ...(Number.isFinite(rec?.renewalCents) ? { renewalCents: rec.renewalCents } : {}),
  });

  async function runFull(rec, st, reason, changes = []) {
    const p = MONITOR_PRODUCTS[rec.product];
    if (!(await stillActive(rec))) { const e = new Error("subscription no longer active"); e.inactive = true; throw e; }
    if (!fence()) throw leaseLost();
    const token = usePg ? await claimRun(rec.subId, st) : null;
    if (usePg && !token) throw claimLost();
    const input = inputFor(p.kind, rec.target, st);
    let g;
    try {
      g = await generate(p.kind, p.slug, input, { buyerKey: `sub:${rec.subId}`, rail: "monitor", priceUsd: Number(p.price) / 100 });
      if (!((g && typeof g === "object") ? g.report : String(g ?? ""))) throw new Error("empty report");
    } catch (e) {
      if (token) await endRun(rec.subId, token).catch(() => {});
      throw e;
    }
    const bundle = (g && typeof g === "object") ? g : { report: String(g ?? "") };
    const id = newReportId();
    const at = new Date(now()).toISOString();
    store.reports[id] = {
      subId: rec.subId, kind: p.kind, product: rec.product, label: p.label, target: rec.target,
      title: bundle.title || rec.target, report: bundle.report,
      sources: Array.isArray(bundle.sources) ? bundle.sources : [], tables: Array.isArray(bundle.tables) ? bundle.tables : [],
      ...(typeof bundle.disclaimer === "string" && bundle.disclaimer ? { disclaimer: bundle.disclaimer } : {}),
      ...(typeof bundle.groundingNote === "string" && bundle.groundingNote ? { groundingNote: bundle.groundingNote } : {}),
      at, reason, changes,
    };
    st.lastFullAt = now(); st.lastReportId = id; st.failures = 0; st.nextAttemptAt = null; st.lastError = null;
    st.runs = keepRuns([...(st.runs || []), { at, reason, reportId: id }], now());
    pruneReports(rec.subId);
    if (usePg) { addedReports.add(id); await endRun(rec.subId, token, id); }
    else persist();
    if (rec.email) {
      // The manage link (a keyed bearer to the Stripe portal) rides ONLY in the
      // subscriber's email; the report JSON/page carry no bearer to the portal.
      notify({ to: rec.email, reason, kind: p.kind, label: p.label, target: rec.target, changes, reportUrl: `${baseUrl}/m/${id}`, ...billingOf(rec, id), priceCents: p.price, ...promoOf(rec), ...(rec?.consent?.startNow === "agreed" ? { startNow: true } : {}) }).catch(() => {});
    }
    return id;
  }

  // An alert that does NOT regenerate (the anti-flap gap blocked a paid re-run):
  // links the latest report and says what changed.
  async function alertOnly(rec, st, reason, changes) {
    const p = MONITOR_PRODUCTS[rec.product];
    const at = new Date(now()).toISOString();
    st.runs = keepRuns([...(st.runs || []), { at, reason, reportId: st.lastReportId || null, alertOnly: true }], now());
    persist();
    if (rec.email) {
      const id = st.lastReportId;
      notify({ to: rec.email, reason, kind: p.kind, label: p.label, target: rec.target, changes, reportUrl: id ? `${baseUrl}/m/${id}` : `${baseUrl}/monitors`, ...billingOf(rec, id) }).catch(() => {});
    }
  }

  // A successful step (probe, filing check, or report) ends a backoff episode.
  function recovered(st) { st.failures = 0; st.nextAttemptAt = null; st.lastError = null; }

  function fail(st, e, rec = null) {
    if (e?.leaseLost) return; // not a failure of this subscription: the next holder runs it
    if (e?.inactive) { st.lastError = "subscription not active"; st.nextAttemptAt = now() + DAY; persist(); return; }
    st.failures = (st.failures || 0) + 1;
    const backoff = Math.min(HOUR * 2 ** (st.failures - 1), MAX_BACKOFF_MS);
    st.nextAttemptAt = now() + backoff;
    st.lastError = errMsg(e);
    st.lastErrorAt = new Date(now()).toISOString();
    // A target we keep failing on is not "retry quietly forever while billing":
    // tell the subscriber ONCE (with the manage link) and flag it for the
    // operator; retries continue at the 24h backoff in case it recovers. A
    // welcome run that fails is told at its first failure: the subscriber was
    // promised a first report within minutes, and the retry is an hour out.
    const welcomeFailed = !st.lastFullAt && st.failures === 1;
    if (rec && !st.problemNotifiedAt && (welcomeFailed || st.failures === PERMANENT_FAIL_NOTICE_AT)) {
      st.problemNotifiedAt = new Date(now()).toISOString();
      const p = MONITOR_PRODUCTS[rec.product];
      // A first run that failed is the only mail this subscriber has had, so it
      // carries the renewal terms the welcome mail would have.
      if (rec.email) notify({ to: rec.email, reason: "problem", label: p?.label || "monitor", target: rec.target, changes: [`We have not been able to complete a report for this target (${st.lastError}).`], reportUrl: st.lastReportId ? `${baseUrl}/m/${st.lastReportId}` : `${baseUrl}/monitors`, ...billingOf(rec, st.lastReportId), ...(welcomeFailed ? { withTerms: true, priceCents: p?.price, ...promoOf(rec) } : {}) }).catch(() => {});
    }
    persist();
  }

  // --- per-kind logic ----------------------------------------------------------
  // Returns one of: "full" | "alert" | "checked" | "skip" | "error"
  async function processDomain(rec, st, { force, budget }) {
    let domain;
    try { domain = normDomain(rec.target); }
    catch (e) { st.invalidTarget = errMsg(e); st.nextAttemptAt = now() + DAY; persist(); return "skip"; }
    const first = !st.lastFullAt;
    const fullDue = first || now() - st.lastFullAt >= DOMAIN_FULL_MS;
    // A pending retry (failures > 0) is always due: the backoff in nextAttemptAt
    // already governs WHEN, and a check interval must not push it out a day.
    const retryPending = (st.failures || 0) > 0;
    const checkDue = force || retryPending || !st.lastCheckAt || now() - st.lastCheckAt >= DOMAIN_CHECK_MS;
    if (fullDue) {
      if (!first && capReached(st)) return "skip"; // 30d cap: the scheduled run waits
      if (!budget.allow()) return "skip";
      try {
        // Probe first so the fingerprint baseline is set by the same run.
        const pr = await probeDomain(domain);
        st.signals = pr.signals; st.fingerprint = pr.fingerprint; st.lastCheckAt = now();
        await runFull(rec, st, first ? "welcome" : "scheduled");
        return "full";
      } catch (e) { fail(st, e, rec); return "error"; }
    }
    if (!checkDue) return "skip";
    let pr;
    try { pr = await probeDomain(domain); }
    catch (e) { fail(st, e, rec); return "error"; }
    const prev = st.signals || null, prevFp = st.fingerprint, prevTlsAlerted = st.tlsAlertedFor;
    const changes = describeDomainChanges(prev, pr.signals);
    const changed = !!(st.fingerprint && pr.fingerprint !== st.fingerprint);
    st.signals = pr.signals; st.fingerprint = pr.fingerprint; st.lastCheckAt = now();
    const days = pr.signals?.tls_days_remaining;
    const validTo = pr.signals?.tls_valid_to || null;
    const tlsExpiring = typeof days === "number" && days <= TLS_ALERT_DAYS && st.tlsAlertedFor !== validTo;
    if (!changed && !tlsExpiring) { recovered(st); persist(); return "checked"; }
    const reason = tlsExpiring && !changed ? "tls-expiring" : "change";
    if (tlsExpiring) { st.tlsAlertedFor = validTo; changes.unshift(`TLS certificate expires in ${days} day${days === 1 ? "" : "s"} (valid to ${validTo || "?"})`); }
    const gapOk = !st.lastFullAt || now() - st.lastFullAt >= MIN_FULL_GAP_MS;
    if (gapOk && !capReached(st) && budget.allow()) {
      try { await runFull(rec, st, reason, changes); return "full"; }
      catch (e) {
        // The change is NOT delivered yet: restore the previous baseline so the
        // retry re-detects it (otherwise the new fingerprint would read as
        // "unchanged" and the subscriber would never hear about it).
        st.signals = prev; st.fingerprint = prevFp; st.tlsAlertedFor = prevTlsAlerted;
        fail(st, e, rec); return "error";
      }
    }
    recovered(st);
    await alertOnly(rec, st, reason, changes);
    return "alert";
  }

  async function processFund(rec, st, { force, budget }) {
    const retryPending = (st.failures || 0) > 0;
    const checkDue = force || retryPending || !st.lastCheckAt || now() - st.lastCheckAt >= FUND_CHECK_MS || !st.accession;
    if (!checkDue) return "skip";
    let latest;
    try {
      if (!st.cik) {
        const t = String(rec.target || "").trim();
        const r = /^\d{1,10}$/.test(t) ? await resolveManager({ cik: t }) : await resolveManager({ name: t });
        st.cik = r.cik; st.managerName = r.name || null;
      }
      latest = await latestFiling({ cik: st.cik });
    } catch (e) { fail(st, e, rec); return "error"; }
    st.lastCheckAt = now();
    if (!latest) { recovered(st); st.lastError = "no 13F-HR filings yet"; persist(); return "checked"; }
    const first = !st.accession;
    if (!first && latest.accessionNumber === st.accession) { recovered(st); persist(); return "checked"; }
    if (!first && capReached(st)) { // 30d paid cap: tell them, advance, no paid run
      await alertOnly(rec, st, "filing", [`New 13F-HR filed ${latest.filedDate || "?"} (period ${latest.reportDate || "?"}), accession ${latest.accessionNumber}`]);
      st.accession = latest.accessionNumber; recovered(st); persist(); return "alert";
    }
    if (!budget.allow()) { persist(); return "skip"; }
    try {
      const reason = first ? "welcome" : "filing";
      const changes = first ? [] : [`New 13F-HR filed ${latest.filedDate || "?"} (period ${latest.reportDate || "?"}), accession ${latest.accessionNumber}`];
      await runFull(rec, st, reason, changes);
      st.accession = latest.accessionNumber; st.filedDate = latest.filedDate || null; st.reportDate = latest.reportDate || null;
      persist();
      return "full";
    } catch (e) { fail(st, e, rec); return "error"; }
  }

  // recall: welcome report on first sight; every RECALL_CHECK_MS a FREE probe
  // of the FDA feeds; a recall number not seen before = paid re-run + "recall"
  // email listing the new records. The seen-set advances only after success.
  // token: a welcome brief on first sight; then a FREE keyless probe every
  // TOKEN_CHECK_MS. A changed fact fingerprint (authority flipped, LP lock
  // bucket moved, concentration bucket moved) triggers one paid re-run and a
  // "safety-change" email (the key is kept; the email names the moved facts). The baseline advances only after a
  // filing: welcome report on first sight; then a FREE one-request probe of the
  // company's EDGAR submissions index every FILING_CHECK_MS. An accession not
  // seen before means a paid re-run plus a "filing-new" email naming what
  // landed. The seen-set advances only after a SUCCESSFUL run, so a failed run
  // re-detects the same filings on the retry.
  async function processFiling(rec, st, { force, budget }) {
    if (typeof probeCompanyFilings !== "function") return "skip";
    const retryPending = (st.failures || 0) > 0;
    const checkDue = force || retryPending || !st.lastCheckAt || now() - st.lastCheckAt >= FILING_CHECK_MS || !st.filingKeys;
    if (!checkDue) return "skip";
    let pf;
    try { pf = await probeCompanyFilings(rec.target); }
    catch (e) { fail(st, e, rec); return "error"; }
    st.lastCheckAt = now();
    const first = !st.filingKeys;
    const seen = new Set(st.filingKeys || []);
    const fresh = first ? [] : (pf.filings || []).filter((f) => !seen.has(`${f.accession}|${String(f.form || "").toUpperCase()}`));
    if (!first && !fresh.length) { recovered(st); persist(); return "checked"; }
    const changes = first || typeof describeFilingChanges !== "function" ? [] : describeFilingChanges({ keys: st.filingKeys }, pf);
    if (!first && capReached(st)) { await alertOnly(rec, st, "filing-new", changes); st.filingKeys = pf.keys; recovered(st); persist(); return "alert"; }
    if (!budget.allow()) { persist(); return "skip"; }
    st.filingNew = fresh.slice(0, 3).map((f) => f.accession);   // read what just landed FIRST
    try {
      await runFull(rec, st, first ? "welcome" : "filing-new", changes);
      st.filingKeys = pf.keys; st.filingNew = null; persist();
      return "full";
    } catch (e) { fail(st, e, rec); return "error"; }
  }

  // SUCCESSFUL run, so a failed run re-detects the change on the retry.
  async function processToken(rec, st, { force, budget }) {
    if (typeof probeTokenBrief !== "function") return "skip";
    // The probe is a RugCheck read; while RUGCHECK_TOOLS is off it can only
    // fail, so the watch waits instead of counting failures.
    if (!rugcheckEnabled()) return "skip";
    const retryPending = (st.failures || 0) > 0;
    const checkDue = force || retryPending || !st.lastCheckAt || now() - st.lastCheckAt >= TOKEN_CHECK_MS || !st.tokenFingerprint;
    if (!checkDue) return "skip";
    let pr;
    try { pr = await probeTokenBrief(rec.target); }
    catch (e) { fail(st, e, rec); return "error"; }
    st.lastCheckAt = now();
    const prevSignals = st.tokenSignals || null, prevFp = st.tokenFingerprint || null;
    const first = !prevFp;
    // A baseline stored before the risk band was dropped from the signals has
    // a different fingerprint with the same facts: it is re-based quietly, and
    // only a moved fact bucket is a change.
    const changed = !first && pr.fingerprint !== prevFp && !(prevSignals && typeof describeTokenChanges === "function" && describeTokenChanges(prevSignals, pr.signals).length === 0);
    st.tokenSignals = pr.signals; st.tokenFingerprint = pr.fingerprint;
    if (!first && !changed) { recovered(st); persist(); return "checked"; }
    const changes = first || typeof describeTokenChanges !== "function" ? [] : describeTokenChanges(prevSignals, pr.signals);
    if (!first && capReached(st)) { await alertOnly(rec, st, "safety-change", changes); recovered(st); persist(); return "alert"; }
    const gapOk = !st.lastFullAt || now() - st.lastFullAt >= MIN_FULL_GAP_MS;
    if (!gapOk || !budget.allow()) { recovered(st); if (!first) await alertOnly(rec, st, "safety-change", changes); persist(); return "alert"; }
    try { await runFull(rec, st, first ? "welcome" : "safety-change", changes); persist(); return "full"; }
    catch (e) { st.tokenSignals = prevSignals; st.tokenFingerprint = prevFp; fail(st, e, rec); return "error"; }
  }

  async function processRecall(rec, st, { force, budget }) {
    if (typeof probeRecalls !== "function") return "skip";
    const retryPending = (st.failures || 0) > 0;
    const checkDue = force || retryPending || !st.lastCheckAt || now() - st.lastCheckAt >= RECALL_CHECK_MS || !st.recallIds;
    if (!checkDue) return "skip";
    let pr;
    try { pr = await probeRecalls(rec.target); }
    catch (e) { fail(st, e, rec); return "error"; }
    st.lastCheckAt = now();
    const seen = new Set(st.recallIds || []);
    const first = !st.recallIds;
    const fresh = first ? [] : pr.items.filter((x) => x.recallNumber && !seen.has(x.recallNumber));
    if (!first && !fresh.length) { recovered(st); persist(); return "checked"; }
    const recallChanges = fresh.slice(0, 10).map((x) => `${x.recallInitiated || "?"} · ${x.classification || "?"} · ${x.firm || "?"}: ${x.product || "?"} (${x.reason || "no reason given"})`);
    if (fresh.length > 10) recallChanges.push(`...and ${fresh.length - 10} more`);
    if (!first && capReached(st)) { await alertOnly(rec, st, "recall", recallChanges); st.recallIds = pr.ids; recovered(st); persist(); return "alert"; }
    if (!budget.allow()) { persist(); return "skip"; }
    try {
      const changes = recallChanges;
      await runFull(rec, st, first ? "welcome" : "recall", changes);
      st.recallIds = pr.ids; persist();
      return "full";
    } catch (e) { fail(st, e, rec); return "error"; }
  }

  // weather: one forecast read a day (WEATHER_CHECK_MS) for the days in the
  // next WATCH_DAYS that meet the watch's rule. First sight = welcome report;
  // later, a report only when a day meets the rule that no earlier report
  // named (a day keeps its place in weatherDays for 30 days, so the same
  // frost night is reported once). A day that stops meeting it sends nothing.
  async function processWeather(rec, st, { force, budget }) {
    if (typeof probeWeatherWatch !== "function") return "skip";
    const retryPending = (st.failures || 0) > 0;
    const first = !st.weatherDays;
    const checkDue = force || retryPending || first || !st.lastCheckAt || now() - st.lastCheckAt >= WEATHER_CHECK_MS;
    if (!checkDue) return "skip";
    let pr;
    try { pr = await probeWeatherWatch(rec.target); }
    catch (e) { fail(st, e, rec); return "error"; }
    st.lastCheckAt = now();
    const seen = new Set(st.weatherDays || []);
    const fresh = first ? pr.hits : pr.hits.filter((h) => !seen.has(h.date));
    const keepFrom = new Date(now() - 30 * DAY).toISOString().slice(0, 10);
    const remember = () => { st.weatherDays = [...new Set([...(st.weatherDays || []), ...pr.ids])].filter((d) => d >= keepFrom).sort().slice(-60); };
    if (!first && !fresh.length) { recovered(st); persist(); return "checked"; }
    const changes = fresh.slice(0, 10).map((h) => `${h.date}: ${pr.rule} (${h.value} ${pr.unit})`);
    if (!first && capReached(st)) { await alertOnly(rec, st, "weather", changes); remember(); recovered(st); persist(); return "alert"; }
    if (!budget.allow()) { persist(); return "skip"; }
    try {
      await runFull(rec, st, first ? "welcome" : "weather", changes);
      remember(); persist();
      return "full";
    } catch (e) { fail(st, e, rec); return "error"; }
  }

  // ipo: a weekly digest (deterministic, cheap). First sight = welcome; then
  // every IPO_DIGEST_MS a "digest" run - only when the week had filings
  // matching the keyword (a no-filings week is a checked, no email).
  async function processIpo(rec, st, { force, budget }) {
    if (typeof probeIpos !== "function") return "skip";
    const retryPending = (st.failures || 0) > 0;
    const first = !st.lastFullAt;
    const due = force || retryPending || first || now() - st.lastFullAt >= IPO_DIGEST_MS;
    if (!due) return "skip";
    let pr;
    try { pr = await probeIpos({ days: 7, keyword: rec.target === "all" ? "" : rec.target }); }
    catch (e) { fail(st, e, rec); return "error"; }
    st.lastCheckAt = now();
    if (!first && !pr.rows.length) { recovered(st); st.lastFullAt = now(); persist(); return "checked"; }
    if (!first && capReached(st)) { recovered(st); st.lastFullAt = now(); persist(); return "checked"; }
    if (!budget.allow()) { persist(); return "skip"; }
    try {
      const priced = pr.rows.filter((r) => r.stage === "priced").length;
      const changes = pr.rows.length ? [`${priced} priced IPO${priced === 1 ? "" : "s"} and ${pr.rows.length - priced} new registration${pr.rows.length - priced === 1 ? "" : "s"} this week`] : [];
      await runFull(rec, st, first ? "welcome" : "digest", changes);
      st.ipoIds = pr.ids; persist();
      return "full";
    } catch (e) { fail(st, e, rec); return "error"; }
  }

  // research: there is no cheap probe for "did the answer change" - the
  // product IS the weekly re-run. Welcome report on first sight, then a fresh
  // paid run every RESEARCH_RERUN_MS; past the 30-day cap it waits (no alert
  // has anything to say), the cap resets as old runs age out.
  async function processResearch(rec, st, { force, budget }) {
    const retryPending = (st.failures || 0) > 0;
    const first = !st.lastFullAt;
    const due = force || retryPending || first || now() - st.lastFullAt >= RESEARCH_RERUN_MS;
    if (!due) return "skip";
    st.lastCheckAt = now();
    if (!first && capReached(st)) { recovered(st); persist(); return "checked"; }
    if (!budget.allow()) { persist(); return "skip"; }
    try {
      await runFull(rec, st, first ? "welcome" : "scheduled", first ? [] : ["Weekly re-run of your question from live sources"]);
      persist();
      return "full";
    } catch (e) { fail(st, e, rec); return "error"; }
  }

  // insider: welcome report on first sight; daily FREE probe of Form 4
  // accessions against the ticker; a new accession = paid re-run + "filing"
  // email. The seen-set advances only after a successful report.
  async function processInsider(rec, st, { force, budget }) {
    if (typeof probeInsiderFilings !== "function") return "skip";
    const retryPending = (st.failures || 0) > 0;
    const checkDue = force || retryPending || !st.lastCheckAt || now() - st.lastCheckAt >= INSIDER_CHECK_MS || !st.form4Ids;
    if (!checkDue) return "skip";
    let pf;
    try { pf = await probeInsiderFilings({ ticker: rec.target, days: 90, limit: 40 }); }
    catch (e) { fail(st, e, rec); return "error"; }
    st.lastCheckAt = now();
    const seen = new Set(st.form4Ids || []);
    const first = !st.form4Ids;
    const fresh = first ? [] : pf.filings.filter((f) => !seen.has(f.accessionNumber));
    if (!first && !fresh.length) { recovered(st); persist(); return "checked"; }
    const f4Changes = fresh.slice(0, 8).map((f) => `Form 4 filed ${f.filedDate}: ${String(f.displayNames?.[0] || "reporting person").replace(/\s*\(CIK[^)]*\)\s*$/i, "")}`);
    if (fresh.length > 8) f4Changes.push(`...and ${fresh.length - 8} more`);
    if (!first && capReached(st)) { await alertOnly(rec, st, "filing", f4Changes); st.form4Ids = pf.ids; recovered(st); persist(); return "alert"; }
    if (!budget.allow()) { persist(); return "skip"; }
    try {
      const changes = f4Changes;
      await runFull(rec, st, first ? "welcome" : "filing", changes);
      st.form4Ids = pf.ids; persist();
      return "full";
    } catch (e) { fail(st, e, rec); return "error"; }
  }

  async function processSub(rec, opts) {
    const p = MONITOR_PRODUCTS[rec.product];
    if (!p) return "skip";
    const st = stateOf(rec.subId);
    st.product = rec.product; st.target = rec.target;
    if (!opts.force && st.nextAttemptAt && now() < st.nextAttemptAt) return "skip";
    if (p.kind === "domain") return processDomain(rec, st, opts);
    if (p.kind === "fund") return processFund(rec, st, opts);
    if (p.kind === "filing") return processFiling(rec, st, opts);
    if (p.kind === "token") return processToken(rec, st, opts);
    if (p.kind === "recall") return processRecall(rec, st, opts);
    if (p.kind === "ipo") return processIpo(rec, st, opts);
    if (p.kind === "research") return processResearch(rec, st, opts);
    if (p.kind === "insider") return processInsider(rec, st, opts);
    if (p.kind === "weather") return processWeather(rec, st, opts);
    return "skip";
  }

  // --- the tick ---------------------------------------------------------------
  let ticking = false;
  async function tick({ force = false, subId = null } = {}) {
    if (ticking) return { skipped: "busy" };
    // Set before the first await: a second call while the lock is being
    // taken must not pass the check too.
    ticking = true;
    try {
      if (usePg) {
        await ready;
        // The state database: the tick runs under the lease, renewed while it
        // runs; when the database cannot say who holds it the tick is skipped
        // (no fail-open: a run pays for a report and emails it).
        const r = await withLease("monitor-scheduler", { owner: me, ttlMs: LOCK_STALE_MS, log }, async (lease) => {
          // The row is the freshest view of what other containers ran; a
          // subscription's state is taken from whichever copy ran it last, so a
          // run of ours whose save did not land is not forgotten (and paid for
          // again). A row that cannot be read skips the tick.
          const rd = await doc.read();
          if (!rd.ok) { log(`[monitors] could not read the run history (${errMsg(doc.lastError || "")}); tick skipped`); return { skipped: "locked" }; }
          if (typeof subs.reload === "function") await subs.reload();
          const row = shapeStore(rd.exists ? rd.body : null);
          store = { ...store, lock: { owner: me, at: now() }, subs: mergeSubsByNewest(store.subs, row.subs), reports: { ...store.reports, ...row.reports } };
          fence = () => lease.stillHeld();
          try { return await runTick({ force, subId }); }
          finally { fence = () => true; await releaseLock(); } // lands before the lease is released
        });
        return r.ran ? r.result : { skipped: "locked" };
      }
      if (!(await acquireLock())) return { skipped: "locked" };
      try { return await runTick({ force, subId }); }
      finally { await releaseLock(); }
    } finally { ticking = false; }
  }
  // A first month a promotion code made free is a free trial: the subscriber
  // is emailed before the first full charge, once, between TRIAL_NOTICE_LEAD_MS
  // (7 days) and TRIAL_NOTICE_MIN_MS (3 days) before the period ends (the
  // period end Stripe reported, else 28 days from the start). A notice that
  // would land under three days before the charge is still sent, and logged.
  const TRIAL_NOTICE_LEAD_MS = 7 * 86_400_000;
  const TRIAL_NOTICE_MIN_MS = 3 * 86_400_000;
  async function trialEndNotices(active) {
    let sent = 0;
    for (const rec of active) {
      if (Number(rec?.firstPeriodCents) !== 0 || rec?.firstPeriodCents == null || !rec.email) continue;
      const st = stateOf(rec.subId);
      if (st.trialNoticeAt) continue;
      const endMs = Number(rec.currentPeriodEnd) > 0 ? Number(rec.currentPeriodEnd) * 1000 : (Date.parse(rec.createdAt) || 0) + 28 * 86_400_000;
      if (!(endMs > 0) || now() < endMs - TRIAL_NOTICE_LEAD_MS || now() >= endMs) continue;
      const p = MONITOR_PRODUCTS[rec.product];
      if (!p) continue;
      if (endMs - now() < TRIAL_NOTICE_MIN_MS) log(`[monitors] trial-end notice for ${String(rec.subId).slice(0, 14)} sent under three days before the first charge`);
      try {
        const delivered = await notify({ to: rec.email, reason: "trial-ending", label: p.label, target: rec.target, renewsOn: new Date(endMs).toISOString().slice(0, 10), reportUrl: st.lastReportId ? `${baseUrl}/m/${st.lastReportId}` : `${baseUrl}/monitors`, ...billingOf(rec, st.lastReportId), priceCents: p.price, ...promoOf(rec) });
        // The email sender answers false when the mail did not go out: tried again next tick.
        if (delivered === false) throw new Error("the email was not sent");
        st.trialNoticeAt = now();
        sent++;
      } catch (e) { log(`[monitors] trial-end notice not sent (${errMsg(e)}); retried next tick`); }
    }
    return sent;
  }

  // Two notices every subscriber gets, card or wallet, each sent by the
  // tick and recorded in the subscription's state only when the mail went out
  // (a send that did not is tried again next tick; one log line per tick).
  //
  // The yearly reminder: once in each year of a subscription's life, from
  // RENEWAL_REMINDER_LEAD_MS (14 days) before the anniversary of its start,
  // an email that names the monitor, the price and period, and how to cancel.
  //
  // The terms notice: MONITOR_TERMS_NOTICE_DATE (YYYY-MM-DD, set by the
  // operator when the terms that cover subscriptions change in a way that
  // matters to a subscriber) sends each subscription that began before that
  // day one email naming the day and how to cancel. Unset, a day that is
  // not a calendar day, or a day after today: nothing is sent. A subscription
  // is told once per day value.
  //
  // No price notice exists because no price change does: a subscription is
  // created with its price inline and nothing here or in the subscription
  // modules updates it (scripts/test-monitor-scheduler.js reads for that).
  const YEAR_MS = 365 * DAY;
  const RENEWAL_REMINDER_LEAD_MS = 14 * DAY;
  function termsNoticeDay() {
    let v = "";
    try { v = String(termsNoticeDate() || "").trim(); } catch { v = ""; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
    const ms = Date.parse(`${v}T00:00:00Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== v || ms > now()) return null;
    return { day: v, ms };
  }
  async function lifecycleNotices(active) {
    const out = { reminders: 0, termsNotices: 0, unsent: 0 };
    const terms = termsNoticeDay();
    for (const rec of active) {
      if (!rec?.email) continue;
      const p = MONITOR_PRODUCTS[rec.product];
      const born = Date.parse(rec.createdAt || "");
      if (!p || !Number.isFinite(born)) continue;
      if (!fence()) break;
      const st = stateOf(rec.subId);
      const base = { to: rec.email, label: p.label, target: rec.target, ...billingOf(rec, st.lastReportId), priceCents: Number.isFinite(rec?.renewalCents) && rec.renewalCents > 0 ? rec.renewalCents : p.price };
      // Year n's reminder is due from 14 days before the nth anniversary.
      const year = Math.floor((now() - born + RENEWAL_REMINDER_LEAD_MS) / YEAR_MS);
      if (year >= 1 && !(Number(st.renewalReminderYear) >= year)) {
        try {
          const delivered = await notify({ ...base, reason: "renewal-reminder", reportUrl: st.lastReportId ? `${baseUrl}/m/${st.lastReportId}` : `${baseUrl}/monitors` });
          if (delivered === false) throw new Error("the email was not sent");
          st.renewalReminderYear = year; st.renewalReminderAt = now(); out.reminders++;
        } catch { out.unsent++; }
      }
      if (terms && born < terms.ms && st.termsNoticeFor !== terms.day) {
        try {
          const delivered = await notify({ ...base, reason: "terms-updated", termsDate: terms.day, reportUrl: `${baseUrl}/terms` });
          if (delivered === false) throw new Error("the email was not sent");
          st.termsNoticeFor = terms.day; st.termsNoticeAt = now(); out.termsNotices++;
        } catch { out.unsent++; }
      }
    }
    if (out.unsent) log(`[monitors] ${out.unsent} renewal or terms notice(s) not sent; retried next tick`);
    return out;
  }

  async function runTick({ force, subId }) {
    const started = now();
    const summary = { full: 0, alert: 0, checked: 0, skip: 0, error: 0, deferred: 0, active: 0 };
    let fullCount = 0;
    const budget = { allow: () => { if (fullCount >= MAX_FULL_PER_TICK) { summary.deferred++; return false; } fullCount++; return true; } };
    // A record without its own id is never run: every such record would
    // share one state entry (the key "undefined"), so one would be served
    // and the rest not served. It is skipped and named loudly.
    const listed = subs.listActive();
    const noId = listed.filter((r) => typeof r?.subId !== "string" || !r.subId);
    if (noId.length) {
      summary.noId = noId.length;
      log(`[monitors] ALERT: ${noId.length} active subscription record(s) without a subscription id skipped (products: ${[...new Set(noId.map((r) => String(r?.product || "?")))].join(", ").slice(0, 200)}); fix the records before they are served`);
    }
    const active = listed.filter((r) => typeof r?.subId === "string" && r.subId && (!subId || r.subId === subId));
    summary.active = active.length;
    if (!subId) {
      summary.trialNotices = await trialEndNotices(active);
      const sent = await lifecycleNotices(active);
      summary.renewalReminders = sent.reminders; summary.termsNotices = sent.termsNotices;
    }
    for (const rec of active) {
      // Fencing: a tick whose lease was lost stops here; the next holder
      // picks up the subscriptions not yet run.
      if (!fence()) { summary.lost = true; break; }
      let r;
      try { r = await processSub(rec, { force, budget }); }
      catch (e) { fail(stateOf(rec.subId), e); r = "error"; }
      summary[r] = (summary[r] || 0) + 1;
      // Keep the lock fresh ON DISK during long ticks (10 paid reports can
      // take longer than LOCK_STALE_MS) so another replica does not reclaim it.
      await renewLock();
      await sleep(0);
    }
    store.lastTickAt = new Date(now()).toISOString();
    store.lastTick = { ...summary, ms: now() - started, owner: me };
    persist();
    log(`[monitors] tick: ${summary.active} active, ${summary.full} full, ${summary.alert} alerts, ${summary.checked} checked, ${summary.error} errors, ${summary.deferred} deferred${summary.noId ? `, ${summary.noId} without an id` : ""}${summary.lost ? ", stopped: lease lost" : ""} (${now() - started}ms)`);
    return summary;
  }

  // --- read surfaces ------------------------------------------------------------
  // The delivered-report shape the report page polls (same as /api/r/:id).
  // A miss re-reads the shared store at most once per 5s (another replica may
  // have just delivered it) - an id scanner cannot turn every miss into a read.
  // In the state database the store is read asynchronously: a miss schedules
  // one re-read (throttled the same way) and the next poll of the report page
  // sees it; on the volume the re-read is immediate.
  let lastMissReadAt = 0;
  function fromDisk(reportId) {
    if (now() - lastMissReadAt < 5000) return null;
    lastMissReadAt = now();
    if (usePg) {
      void doc.load(null).then((j) => { const row = shapeStore(j); for (const [id, r] of Object.entries(row.reports)) if (!store.reports[id]) store.reports[id] = r; });
      return null;
    }
    return shapeStore(doc.loadSync(null)).reports[reportId] || null;
  }
  function reportView(reportId) {
    const r = (Object.hasOwn(store.reports, reportId) ? store.reports[reportId] : null) || fromDisk(reportId);
    if (!r) return null;
    if (!store.reports[reportId]) store.reports[reportId] = r;
    return {
      status: "done", kind: r.kind, title: r.title, report: r.report, sources: r.sources, tables: r.tables, at: r.at,
      ...(r.disclaimer ? { disclaimer: r.disclaimer } : {}),
      ...(r.groundingNote ? { groundingNote: r.groundingNote } : {}),
      monitor: { label: r.label, target: r.target, reason: r.reason, changes: r.changes || [] },
    };
  }
  const subIdOfReport = (reportId) => (store.reports[reportId] || fromDisk(reportId))?.subId || null;
  // For a buyer's link to a report another container delivered: on a miss
  // the stored document is read once (one shared read at a time, at most one
  // a second) and the lookup tried again, so the first open is not a 404.
  let missLoad = null, missLoadAt = 0;
  async function loadMissing(reportId) {
    if (Object.hasOwn(store.reports, reportId)) return store.reports[reportId];
    if (!usePg) return fromDisk(reportId);
    if (!missLoad && now() - missLoadAt >= 1000) {
      missLoadAt = now();
      missLoad = doc.load(null).then((j) => {
        const row = shapeStore(j);
        for (const [id, r] of Object.entries(row.reports)) if (!store.reports[id]) store.reports[id] = r;
      }).catch(() => {}).finally(() => { missLoad = null; });
    }
    if (missLoad) await missLoad;
    return store.reports[reportId] || null;
  }
  async function reportViewFresh(reportId) { await loadMissing(reportId); return reportView(reportId); }
  async function subIdOfReportFresh(reportId) { return (await loadMissing(reportId))?.subId || null; }

  function status() {
    const listed = subs.listActive();
    const active = listed.filter((r) => typeof r?.subId === "string" && r.subId);
    const withoutId = listed.length - active.length; // never run (see runTick)
    const rows = active.map((rec) => {
      const st = store.subs[rec.subId] || {};
      return {
        subId: rec.subId, product: rec.product, kind: MONITOR_PRODUCTS[rec.product]?.kind || null, target: rec.target,
        lastCheckAt: st.lastCheckAt ? new Date(st.lastCheckAt).toISOString() : null,
        lastFullAt: st.lastFullAt ? new Date(st.lastFullAt).toISOString() : null,
        lastReportId: st.lastReportId || null, failures: st.failures || 0, lastError: st.lastError || null,
        nextAttemptAt: st.nextAttemptAt ? new Date(st.nextAttemptAt).toISOString() : null,
        accession: st.accession || null, grade: st.signals?.grade ?? null, tlsDays: st.signals?.tls_days_remaining ?? null,
        fullsLast30d: fullsIn30d(st), capReached: capReached(st), problemNotifiedAt: st.problemNotifiedAt || null,
        runs: (st.runs || []).slice(-5),
      };
    });
    return { owner: me, lock: store.lock, lastTickAt: store.lastTickAt || null, lastTick: store.lastTick || null, active: rows.length, ...(withoutId ? { withoutId } : {}), reports: Object.keys(store.reports).length, subs: rows };
  }

  let timer = null;
  function start() {
    if (timer) return timer;
    timer = setInterval(() => { tick().catch((e) => log(`[monitors] tick threw: ${errMsg(e)}`)); }, TICK_MS);
    timer.unref?.();
    // First tick shortly after boot so a fresh subscriber's welcome report is
    // not a 10-minute wait after a deploy.
    const first = setTimeout(() => { tick().catch((e) => log(`[monitors] first tick threw: ${errMsg(e)}`)); }, 90_000);
    first.unref?.();
    log(`[monitors] scheduler armed (tick ${TICK_MS / 60000}m, domain check ${DOMAIN_CHECK_MS / HOUR}h / full ${DOMAIN_FULL_MS / DAY}d, fund check ${FUND_CHECK_MS / HOUR}h, max ${MAX_FULL_PER_TICK} full/tick)`);
    return timer;
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { tick, reportView, reportViewFresh, subIdOfReport, subIdOfReportFresh, status, start, stop, ready: () => ready, flush: () => doc.flush(), _store: () => store, _touchedCount: () => touched.size };
}
