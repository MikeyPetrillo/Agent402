// Unclaimed refunds: when an owed debt is presumed abandoned, and the annual
// report that lists it. No imports and no state: the refund ledger
// (src/refund-ledger.js) reads dormancyStart for the operator's "remit"
// action, and /__operator/refunds/dormant.json builds the report from the
// ledger's owed rows.
//
// The rules (North Carolina, the holder's home state; a wallet buyer has no
// last known address, so the debt is reported there):
//   - money or credits owed to a customer are presumed abandoned three years
//     after the obligation accrued (G.S. 116B-53(c)(7)); a debt accrues when
//     the ledger books it (createdAt);
//   - the report is due before November 1 and covers what became presumed
//     abandoned in the 12 months before July 1 (G.S. 116B-60); a debt that
//     reached dormancy before that window and was never reported is listed
//     too, marked late;
//   - an owner's property under the aggregate threshold is reported in
//     aggregate, without owner detail, and needs no owner notice
//     (G.S. 116B-59, 116B-60): $50, and $25 for a report due on or after
//     2026-12-01.
// Nothing here changes a row: a row leaves the owed list only by the
// operator's "remit" action, with the report reference and a note.
//
// From July 1 (the day after a cutoff) a row presumed abandoned by that
// cutoff is listed for its report: refund-run holds it (a repayment after the
// report lists it would pay the owner twice, once from us and once from the
// state), and the unclaimedReport word on /api/gateway-status reads due until
// every such row is remitted, overdue once November 1 has passed. During the
// filing season (July 1 to October 31) the report covers the cutoff just
// passed. Unspent prepaid credit balances with no activity for three years
// are money owed to a customer too: the report carries them as a block of
// counts and totals (src/credits.js keeps each balance as it is).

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

/** True when an owed debt is listed by the report for the last cutoff before
 *  `now`, so a repayment must wait for its remit (refund-run holds it). Our
 *  own synthetic rows are never reported and never held. */
export function listedForReport(row, now = Date.now()) {
  if (!row || (row.status && row.status !== "owed") || row.synthetic) return false;
  const at = Number(row.createdAt);
  return Number.isFinite(at) && at > 0 && at <= lastReportCutoff(now).listedBy;
}

/** The public unclaimedReport word from the owed rows: ok when no row is
 *  listed for the last cutoff's report and not yet remitted; due while one
 *  is and that report's due date (November 1) has not come; overdue after;
 *  unknown when the ledger could not be read (rows is not a list: the read
 *  returns null then), never ok. */
export function unclaimedReportWord(rows, now = Date.now()) {
  if (!Array.isArray(rows)) return "unknown";
  const listed = rows.some((r) => listedForReport(r, now));
  if (!listed) return "ok";
  return now < lastReportCutoff(now).dueMs ? "due" : "overdue";
}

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
 * rows: [{ id, slug, network, priceUsd, createdAt, dormantOn, late, aggregate }] }.
 */
export function dormancyReport(rows, now = Date.now(), { credits = null } = {}) {
  const cut = reportCutoff(now);
  const threshold = aggregateThresholdUsd(cut.reportDueBy);
  const periodStartMs = Date.parse(`${cut.periodStart}T00:00:00Z`);
  const listed = [];
  let syntheticExcluded = 0;
  for (const r of rows || []) {
    if (!r || (r.status && r.status !== "owed")) continue;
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
    const k = ownerKey(r.payer) ?? `row:${r.id}`;
    byOwner.set(k, usd((byOwner.get(k) || 0) + Number(r.priceUsd || 0)));
  }
  const out = [];
  const agg = { owners: new Set(), count: 0, totalUsd: 0 };
  const det = { owners: new Set(), count: 0, totalUsd: 0 };
  let late = 0;
  for (const { r, dormant } of listed) {
    const k = ownerKey(r.payer) ?? `row:${r.id}`;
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
    count: out.length, totalUsd: usd(agg.totalUsd + det.totalUsd), owners: byOwner.size,
    aggregate: view(agg), detailed: view(det), late, syntheticExcluded,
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
/** Unspent prepaid credit balances presumed abandoned by the cutoff: a key
 *  with a balance and no activity for DORMANCY_YEARS by then. Counts and
 *  totals only, never a key, a key id or an email; owners (one email) under
 *  the aggregate threshold are totaled in aggregate. Nothing is changed. */
export function dormantCreditBalances(recs, cut, threshold) {
  const listedBy = dormancyStart(cut.cutoffMs);
  const byOwner = new Map();
  let keys = 0, total = 0, undated = 0, returnedExcluded = 0;
  for (const rec of recs || []) {
    const bal = Number(rec?.balanceMicro) || 0;
    if (!(bal > 0)) continue;
    if (rec.disabled && RETURNED_CAUSES.has(rec.disabledReason)) { returnedExcluded++; continue; }
    const at = creditActivityAt(rec);
    if (!at) { undated++; continue; }
    if (at > listedBy) continue;
    const usdBal = bal / 1e6;
    const k = (typeof rec.emailKey === "string" && rec.emailKey) || (typeof rec.email === "string" && rec.email.trim().toLowerCase()) || `key:${keys}`;
    byOwner.set(k, usd((byOwner.get(k) || 0) + usdBal));
    keys++; total = usd(total + usdBal);
  }
  const agg = { owners: 0, totalUsd: 0 }, det = { owners: 0, totalUsd: 0 };
  for (const v of byOwner.values()) { const b = v < threshold ? agg : det; b.owners++; b.totalUsd = usd(b.totalUsd + v); }
  return { lastActivityBy: ISO_DAY(listedBy), keys, owners: byOwner.size, totalUsd: total, aggregate: agg, detailed: det, undated, returnedExcluded };
}
