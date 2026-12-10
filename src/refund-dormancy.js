// Unclaimed refunds: when an owed debt is presumed abandoned, and the annual
// report that lists it. One leaf import (the paid share), and no state but the public word's
// short memo (unclaimedReportWordShared): the refund ledger
// (src/refund-ledger.js) reads dormancyStart for the operator's "remit"
// action, and /__operator/refunds/dormant.json builds the report from the
// ledger's owed rows.
//
// The rules (North Carolina, the holder's home state; a wallet buyer has no
// last known address, so the debt is reported there):
//   - money or credits owed to a customer are presumed abandoned three years
//     after the obligation accrued; a debt accrues when the ledger books it
//     (createdAt);
//   - the report is due before November 1 and covers what became presumed
//     abandoned in the 12 months before July 1; a debt that
//     reached dormancy before that window and was never reported is listed
//     too, marked late;
//   - an owner's property under the aggregate threshold is reported in
//     aggregate, without owner detail, and needs no owner notice: $50, and
//     $25 for a report due on or after
//     2026-12-01.
// Nothing here changes a row: a row leaves the owed list only by the
// operator's "remit" action, with the report reference and a note.
//
// From July 1 (the day after a cutoff) a row presumed abandoned by that
// cutoff is listed for its report: refund-run holds it (a repayment after the
// report lists it would pay the owner twice, once from us and once from the
// state), and the unclaimedReport word on /api/gateway-status reads due until
// every such row is remitted, overdue once the November 1 due date of the
// earliest report that listed one has passed. During the
// filing season (July 1 to October 31) the report covers the cutoff just
// passed. Unspent prepaid credit balances with no activity for three years
// are money owed to a customer too: the report carries them as a block of
// counts and totals with each listed key's id; the balance stays on the key
// until the operator's credits remit (src/credits.js remitDormant) records it
// with the report reference, and the word reads due or overdue for it too.
// A sanctions-blocked row is listed, labeled as blocked property that is never
// remitted to the state (OFAC rules govern it), outside the state report's
// totals, and never paid by refund-run.
import { cashValueMicroOf } from "./credits-paid-share.js";

export const DORMANCY_YEARS = 3;
const ISO_DAY = (ms) => new Date(ms).toISOString().slice(0, 10);

/** `ms` moved by whole calendar years (UTC). */
function addYears(ms, years) {
  const d = new Date(ms);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.getTime();
}

/** The latest createdAt a debt may have and be presumed abandoned at `now`. */
export function dormancyStart(now = Date.now()) {
  return addYears(now, -DORMANCY_YEARS);
}

/** When a debt booked at `createdAt` is presumed abandoned. */
export function dormantOn(createdAt) {
  return addYears(createdAt, DORMANCY_YEARS);
}

/** Aggregate thresholds by the report's due date, newest first. */
export const AGGREGATE_THRESHOLDS = Object.freeze([
  Object.freeze({ dueOnOrAfter: "2026-12-01", usd: 25 }),
  Object.freeze({ dueOnOrAfter: "0000-01-01", usd: 50 }),
]);
export function aggregateThresholdUsd(reportDueBy) {
  return AGGREGATE_THRESHOLDS.find((t) => String(reportDueBy) >= t.dueOnOrAfter).usd;
}

/** The next June 30 cutoff on or after `now` (UTC), with its report window
 *  and due date. */
export function nextReportCutoff(now = Date.now()) {
  const year = new Date(now).getUTCFullYear();
  const endOf = (y) => Date.UTC(y, 5, 30, 23, 59, 59, 999);
  const y = now <= endOf(year) ? year : year + 1;
  return {
    cutoffMs: endOf(y),
    cutoff: `${y}-06-30`,
    periodStart: `${y - 1}-07-01`,
    reportDueBy: `${y}-11-01`,
  };
}

/** The cutoff whose report is being prepared or filed at `now`: from July 1
 *  to October 31 the one just passed (its report is due November 1), else
 *  the next. Same shape as nextReportCutoff. */
export function reportCutoff(now = Date.now()) {
  const last = lastReportCutoff(now);
  return last && now < last.dueMs ? last.cut : nextReportCutoff(now);
}

/** The last June 30 cutoff before `now` (UTC), its report's due instant
 *  (November 1, 00:00 UTC) and the latest createdAt a debt may have and be
 *  listed by that report (`listedBy`). */
export function lastReportCutoff(now = Date.now()) {
  const y = new Date(now).getUTCFullYear();
  const endOf = (yy) => Date.UTC(yy, 5, 30, 23, 59, 59, 999);
  const yr = now > endOf(y) ? y : y - 1;
  const cut = nextReportCutoff(endOf(yr));
  return { cut, cutoffMs: cut.cutoffMs, dueMs: Date.parse(`${cut.reportDueBy}T00:00:00Z`), listedBy: dormancyStart(cut.cutoffMs) };
}

/** The report a debt (or a credit balance) whose clock started at `at` (ms)
 *  is first listed by: the first June 30 cutoff on or after it is presumed
 *  abandoned, and that report's due instant (November 1, 00:00 UTC). */
export function listingOf(at) {
  const cut = nextReportCutoff(dormantOn(at));
  return { cut, cutoffMs: cut.cutoffMs, dueMs: Date.parse(`${cut.reportDueBy}T00:00:00Z`) };
}

// A row the ledger holds as blocked (its payee is on a sanctions list) is
// blocked property: OFAC rules govern it, so it is never reported or remitted
// to the state as unclaimed property. Once dormant it is listed beside the
// owed rows for the operator, labeled (hold "sanctions-blocked", remitToState
// false), counted apart in `sanctionsBlocked` and left out of the state
// report's counts and totals, and never paid by refund-run. The ledger's
// remit moves an owed row only, so it does not hold the public word.
// An owed Lightning refund its buyer did not claim inside the claim window
// (status "unclaimed", src/refund-ledger.js markRefundUnclaimed) is still owed
// and is reported like any owed row; its buyer may still claim it from us
// until it is remitted (src/lightning-refunds.js reopens it on a valid claim).
const REPORTED_STATUSES = new Set(["owed", "blocked", "unclaimed"]);
/** The label a blocked row carries in the report. */
export const BLOCKED_LABEL = Object.freeze({
  hold: "sanctions-blocked",
  remitToState: false,
  governedBy: "OFAC",
  note: "Blocked property under a sanctions hold: OFAC rules govern it; it is not reported or remitted to the state as unclaimed property and is never repaid while blocked.",
});

/** True when an owed or held debt is listed by the report for the last
 *  cutoff before `now`, so a repayment must wait for its remit (refund-run
 *  holds it). Our own synthetic rows are never reported and never held. */
export function listedForReport(row, now = Date.now()) {
  if (!row || (row.status && !REPORTED_STATUSES.has(row.status)) || row.synthetic) return false;
  const at = Number(row.createdAt);
  return Number.isFinite(at) && at > 0 && at <= lastReportCutoff(now).listedBy;
}

/** The public unclaimedReport word from the owed rows and, while prepaid
 *  credits are built, the key records: ok when nothing listed by a passed
 *  cutoff's report waits for its remit; overdue when any such owed row or
 *  credit balance was first listed by a report whose November 1 due date has
 *  passed (an earlier year's included: a missed report stays overdue); due
 *  otherwise. unknown when either read failed (null), never ok. A held
 *  (blocked) row is reported but never remitted here, so it is not counted. */
export function unclaimedReportWord(rows, now = Date.now(), { credits = [] } = {}) {
  if (!Array.isArray(rows) || !Array.isArray(credits)) return "unknown";
  // One cutoff per call, never one per record: the key records grow with
  // every key ever issued.
  const listedBy = lastReportCutoff(now).listedBy;
  let oldest = Infinity;
  for (const r of rows) {
    if (!r || r.status === "blocked" || (r.status && !REPORTED_STATUSES.has(r.status)) || r.synthetic) continue;
    const at = Number(r.createdAt);
    if (Number.isFinite(at) && at > 0 && at <= listedBy && at < oldest) oldest = at;
  }
  for (const rec of credits) {
    if (!creditDormantBy(rec, listedBy)) continue;
    const at = creditActivityAt(rec);
    if (at < oldest) oldest = at;
  }
  if (oldest === Infinity) return "ok";
  return now < listingOf(oldest).dueMs ? "due" : "overdue";
}

// The public word (/api/gateway-status) is computed at most once per
// UNCLAIMED_WORD_TTL_MS, the window refundsOwedWord (src/credits.js) keeps,
// and concurrent readers share one computation: that surface is public and
// uncached, and the word walks every owed row and every credits key record.
// The memo is the one piece of state here. `read` answers { rows, credits,
// now } (either list null when its read failed). A word of unknown, or a
// read that throws, is not kept (the next read tries again). A remit (the
// ledger's or the credits store's) forgets the memo, so the next read
// computes the word afresh.
export const UNCLAIMED_WORD_TTL_MS = 30_000;
let wordMemo = null;
export function unclaimedReportWordShared(read, { ttlMs = UNCLAIMED_WORD_TTL_MS, now = Date.now() } = {}) {
  if (wordMemo && now - wordMemo.at < ttlMs) return wordMemo.p;
  const p = Promise.resolve().then(read).then((r) => unclaimedReportWord(r?.rows, r?.now ?? now, { credits: r?.credits }));
  const memo = { at: now, p };
  wordMemo = memo;
  const drop = () => { if (wordMemo === memo) wordMemo = null; };
  p.then((w) => { if (w === "unknown") drop(); }, drop);
  return p;
}
/** Forget the shared word: called once a remit has landed. */
export function forgetUnclaimedReportWord() { wordMemo = null; }

const ownerKey = (payer) => {
  const p = typeof payer === "string" ? payer.trim() : "";
  if (!p) return null;
  // EVM addresses are hex: one owner in any case. Every other address is
  // kept exactly as written (base58 and base32 are case-sensitive).
  return /^0x[0-9a-fA-F]{40}$/.test(p) ? p.toLowerCase() : p;
};
const usd = (n) => Number(Number(n || 0).toFixed(6));

/**
 * The report for the next cutoff from owed ledger rows. Lists each owed row
 * presumed abandoned by the cutoff (never one that is younger), our own
 * synthetic rows left out and counted. Rows carry no payer; owners are
 * counted, never named. { cutoff, periodStart, reportDueBy, dormancyYears,
 * aggregateThresholdUsd, count, totalUsd, owners, aggregate: { owners, count,
 * totalUsd }, detailed: { owners, count, totalUsd }, late, syntheticExcluded,
 * sanctionsBlocked: { count, totalUsd }, rows: [{ id, slug, network, priceUsd,
 * createdAt, dormantOn, late, aggregate, and for a blocked row hold,
 * remitToState, governedBy, note }] }. count, totalUsd, owners, late and
 * the two blocks are the state report's: a blocked row is in none of them.
 */
export function dormancyReport(rows, now = Date.now(), { credits = null } = {}) {
  const cut = reportCutoff(now);
  const threshold = aggregateThresholdUsd(cut.reportDueBy);
  const periodStartMs = Date.parse(`${cut.periodStart}T00:00:00Z`);
  const listed = [];
  let syntheticExcluded = 0;
  for (const r of rows || []) {
    if (!r || (r.status && !REPORTED_STATUSES.has(r.status))) continue;
    const at = Number(r.createdAt);
    if (!Number.isFinite(at) || at <= 0) continue;
    const dormant = dormantOn(at);
    if (dormant > cut.cutoffMs) continue;
    if (r.synthetic) { syntheticExcluded++; continue; }
    listed.push({ r, dormant });
  }
  // Owner totals decide which rows are reported in aggregate.
  const byOwner = new Map();
  for (const { r } of listed) {
    if (r.status === "blocked") continue;
    const k = ownerKey(r.payer) ?? `row:${r.id}`;
    byOwner.set(k, usd((byOwner.get(k) || 0) + Number(r.priceUsd || 0)));
  }
  const out = [];
  const agg = { owners: new Set(), count: 0, totalUsd: 0 };
  const det = { owners: new Set(), count: 0, totalUsd: 0 };
  let late = 0;
  const blocked = { count: 0, totalUsd: 0 };
  for (const { r, dormant } of listed) {
    const k = ownerKey(r.payer) ?? `row:${r.id}`;
    if (r.status === "blocked") {
      // Blocked property: listed for the operator, never in the state report.
      blocked.count++; blocked.totalUsd = usd(blocked.totalUsd + Number(r.priceUsd || 0));
      out.push({ id: r.id, slug: r.slug ?? null, network: r.network ?? null, priceUsd: usd(r.priceUsd), createdAt: ISO_DAY(Number(r.createdAt)), dormantOn: ISO_DAY(dormant), late: false, aggregate: false, ...BLOCKED_LABEL });
      continue;
    }
    const inAggregate = byOwner.get(k) < threshold;
    const bucket = inAggregate ? agg : det;
    bucket.owners.add(k); bucket.count++; bucket.totalUsd = usd(bucket.totalUsd + Number(r.priceUsd || 0));
    const isLate = dormant < periodStartMs;
    if (isLate) late++;
    out.push({ id: r.id, slug: r.slug ?? null, network: r.network ?? null, priceUsd: usd(r.priceUsd), createdAt: ISO_DAY(Number(r.createdAt)), dormantOn: ISO_DAY(dormant), late: isLate, aggregate: inAggregate });
  }
  const view = (b) => ({ owners: b.owners.size, count: b.count, totalUsd: b.totalUsd });
  return {
    cutoff: cut.cutoff, periodStart: cut.periodStart, reportDueBy: cut.reportDueBy,
    dormancyYears: DORMANCY_YEARS, aggregateThresholdUsd: threshold,
    count: out.length - blocked.count, totalUsd: usd(agg.totalUsd + det.totalUsd), owners: byOwner.size,
    aggregate: view(agg), detailed: view(det), late, syntheticExcluded,
    sanctionsBlocked: blocked,
    rows: out,
    ...(credits ? { credits: dormantCreditBalances(credits, cut, threshold) } : {}),
  };
}

/** The last activity of a prepaid credits key record (ms): its purchase, a
 *  top-up, a charge or a refund request, whichever came last; 0 when none
 *  reads as a time. */
export function creditActivityAt(rec) {
  const times = [rec?.createdAt, rec?.lastUsedAt, rec?.refundRequest?.at, ...(Array.isArray(rec?.payments) ? rec.payments.map((p) => p?.at) : [])];
  let last = 0;
  for (const t of times) {
    const ms = typeof t === "number" ? t : Date.parse(t);
    if (Number.isFinite(ms) && ms > last) last = ms;
  }
  return last;
}

// A key disabled because its card payment went back to the buyer (a Stripe
// refund or a dispute, or a fraud warning's refund) holds no money owed: it
// is counted apart, never reported.
const RETURNED_CAUSES = new Set(["refunded", "disputed", "fraud-warning"]);

/** True when a credits key's unspent balance is presumed abandoned by `by`
 *  (ms, a cutoff's listedBy): a balance, nothing in flight, no activity since,
 *  not a key whose payment went back to the buyer. */
export function creditDormantBy(rec, by) {
  // Only a balance with a paid share is owed to anyone (src/credits-paid-share.js).
  if (!rec || !(cashValueMicroOf(rec) > 0)) return false;
  if (rec.disabled && RETURNED_CAUSES.has(rec.disabledReason)) return false;
  const at = creditActivityAt(rec);
  return at > 0 && at <= by;
}
/** True when a credits key's balance is listed by the report for the last
 *  cutoff before `now`: the one balance the operator's credits remit takes. */
export function creditListedForReport(rec, now = Date.now()) {
  return creditDormantBy(rec, lastReportCutoff(now).listedBy);
}
/** Unspent prepaid credit balances presumed abandoned by the cutoff: a key
 *  with a balance and no activity for DORMANCY_YEARS by then. Counts and
 *  totals, and each listed key's id and balance for the operator's remit
 *  (never the key itself or an email); owners (one email) under the
 *  aggregate threshold are totaled in aggregate. Nothing is changed. */
export function dormantCreditBalances(recs, cut, threshold) {
  const listedBy = dormancyStart(cut.cutoffMs);
  const byOwner = new Map();
  let keys = 0, total = 0, undated = 0, returnedExcluded = 0;
  const listed = [];
  for (const rec of recs || []) {
    // The balance's cash value: credits loaded free under a promotion code
    // are not owed to anyone and are never reported.
    const bal = cashValueMicroOf(rec);
    if (!(bal > 0)) continue;
    if (rec.disabled && RETURNED_CAUSES.has(rec.disabledReason)) { returnedExcluded++; continue; }
    const at = creditActivityAt(rec);
    if (!at) { undated++; continue; }
    if (at > listedBy) continue;
    const usdBal = bal / 1e6;
    // One owner per email: the email as given (kept on a record with a
    // balance), else its keyed digest, else the older normalized form.
    const k = (typeof rec.email === "string" && rec.email.trim().normalize("NFC").toLowerCase()) || (typeof rec.emailDigest === "string" && rec.emailDigest) || (typeof rec.emailKey === "string" && rec.emailKey) || `key:${keys}`;
    byOwner.set(k, usd((byOwner.get(k) || 0) + usdBal));
    keys++; total = usd(total + usdBal);
    listed.push({ keyId: typeof rec.keyId === "string" ? rec.keyId : null, balanceUsd: usd(usdBal), lastActivity: ISO_DAY(at), owner: k });
  }
  const agg = { owners: 0, totalUsd: 0 }, det = { owners: 0, totalUsd: 0 };
  for (const v of byOwner.values()) { const b = v < threshold ? agg : det; b.owners++; b.totalUsd = usd(b.totalUsd + v); }
  const listedKeys = listed.map(({ owner, ...x }) => ({ ...x, aggregate: byOwner.get(owner) < threshold }));
  return { lastActivityBy: ISO_DAY(listedBy), keys, owners: byOwner.size, totalUsd: total, aggregate: agg, detailed: det, undated, returnedExcluded, listed: listedKeys };
}
