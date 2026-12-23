// Money records kept for their retention period, then removed.
//
//   - sales ledger: 7 years (LEDGER_RETENTION_SALES_YEARS, never under 7)
//   - refund ledger, resolved rows (paid or void): 7 years; a row remitted to
//     North Carolina as unclaimed property: 5 years after its remit (report)
//     date; an owed, sending or blocked row is never removed
//   - sanctions events: 10 years (src/sanctions-events.js; never under 10,
//     and an event still waiting for its report is never removed)
//   - payment refusal records: 90 days (src/payment-refusals.js). Not a money
//     record: this part always deletes, whatever LEDGER_RETENTION says,
//     because 90 days is the period /privacy states.
//   - prepaid credits key records (src/credits.js RETENTION): reduced 3 years
//     after a key's last activity, the reduced record deleted at 7 (never
//     with money on it), and card report purchase records
//     (src/human-checkout.js): deleted 7 years after the purchase (never one
//     whose refund is owed). Like the refusal records, these parts always
//     apply, whatever LEDGER_RETENTION says: /privacy states the periods.
//   - records of a credits top-up paid from a wallet
//     (src/credits-purchase.js): 10 years after their last change; one still
//     open, or held as blocked, is never removed. A money record: counted in
//     a dry run, removed only under LEDGER_RETENTION=apply.
//
// DRY RUN BY DEFAULT. A daily pass under the lease `ledger-retention` counts
// what is past its period and logs the counts; it deletes only while
// LEDGER_RETENTION=apply. The last pass is on /__operator/ledger-retention.json.
// The first pass runs ten minutes after boot. LEDGER_RETENTION=off skips the
// money records; the refusal records are still removed at 90 days.
import { leased } from "./state-db.js";
import { contained } from "./contained-turn.js";

export const SALES_RETENTION_MIN_YEARS = 7;
export const REFUNDS_RETENTION_MIN_YEARS = 7;
/** Years a remitted refund row is kept after its remit (report) date. */
export const REMITTED_RETENTION_YEARS = 5;
const DAY_MS = 86_400_000;

const yearsOf = (v, min) => { const n = Number(v); return Number.isFinite(n) && n >= min ? Math.floor(n) : min; };
export function retentionSettings(env = process.env) {
  return {
    apply: String(env.LEDGER_RETENTION || "").trim().toLowerCase() === "apply",
    off: String(env.LEDGER_RETENTION || "").trim().toLowerCase() === "off",
    salesYears: yearsOf(env.LEDGER_RETENTION_SALES_YEARS, SALES_RETENTION_MIN_YEARS),
    refundYears: yearsOf(env.LEDGER_RETENTION_REFUND_YEARS, REFUNDS_RETENTION_MIN_YEARS),
  };
}
/** The time `years` calendar years before `now` (UTC). */
export function yearsBefore(now, years) {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.getTime();
}

let last = null;
/** The last pass, for the operator view. */
export function ledgerRetentionStatus() { return last ? { ...last } : { ran: false, ...retentionSettings() }; }

/**
 * One pass. `deps` are the three prune functions (tests pass stubs). Never
 * throws: a part that fails is reported with its error and the rest run.
 */
// The parts that always apply (the periods /privacy states), whatever LEDGER_RETENTION says.
export const ALWAYS_APPLIED_PARTS = Object.freeze(["refusals", "creditKeys", "cardReports"]);
/** The purchase-record parts, from the stores the server made (either may be null). */
export function purchaseRecordDeps(stores) {
  const of = () => (typeof stores === "function" ? stores() || {} : {});
  return {
    creditKeys: async (o) => { const s = of().credits; return s?.pruneRetention ? s.pruneRetention(o) : { due: 0, removed: 0, skipped: "store off" }; },
    cardReports: async (o) => { const s = of().reports; return s?.pruneRetention ? s.pruneRetention(o) : { due: 0, removed: 0, skipped: "store off" }; },
    creditPurchases: async (o) => { const s = of().creditPurchases; return s?.pruneRetention ? s.pruneRetention(o) : { due: 0, removed: 0, skipped: "store off" }; },
  };
}

export async function runLedgerRetention({ now = Date.now(), env = process.env, deps = null, stores = null, log = console.log } = {}) {
  const s = retentionSettings(env);
  const d = deps || {
    sales: async (cut, o) => (await import("./sales-ledger.js")).pruneSalesBefore(cut, o),
    refunds: async (cut, o) => (await import("./refund-ledger.js")).pruneResolvedRefundsBefore(cut, o),
    sanctions: async (o) => (await import("./sanctions-events.js")).pruneSanctionsEvents(o),
    refusals: async (o) => (await import("./payment-refusals.js")).prunePaymentRefusals(o),
    ...purchaseRecordDeps(stores),
  };
  const out = { ran: true, at: new Date(now).toISOString(), apply: s.apply, salesYears: s.salesYears, refundYears: s.refundYears, parts: {} };
  const part = async (name, fn) => {
    try { out.parts[name] = await fn(); }
    catch (e) { out.parts[name] = { error: String(e?.message || e).slice(0, 160) }; }
  };
  if (!s.off) {
    await part("sales", () => d.sales(yearsBefore(now, s.salesYears), { apply: s.apply }));
    await part("refunds", () => d.refunds(yearsBefore(now, s.refundYears), { apply: s.apply, remittedBefore: yearsBefore(now, REMITTED_RETENTION_YEARS) }));
    await part("sanctions", () => d.sanctions({ apply: s.apply, now }));
    if (typeof d.creditPurchases === "function") await part("creditPurchases", () => d.creditPurchases({ apply: s.apply, now }));
  }
  for (const k of ALWAYS_APPLIED_PARTS) if (typeof d[k] === "function") await part(k, () => d[k]({ apply: true, now }));
  const line = Object.entries(out.parts).map(([k, v]) => (v.error ? `${k} error (${v.error})` : `${k} ${v.due} past retention${s.apply || ALWAYS_APPLIED_PARTS.includes(k) ? `${v.reduced ? `, ${v.reduced} reduced` : ""}, ${v.removed} removed` : ""}`)).join("; ");
  log(`[ledger-retention] ${s.off ? "money records off (LEDGER_RETENTION=off)" : s.apply ? "applied" : "dry run (LEDGER_RETENTION=apply deletes)"}: ${line}`);
  last = out;
  return out;
}

/** The daily pass under its lease; returns a stop function. */
export function startLedgerRetention({ firstMs = 10 * 60_000, everyMs = DAY_MS, stores = null, log = console.log } = {}) {
  const tick = leased("ledger-retention", { ttlMs: 10 * 60_000, log: console.warn }, () => runLedgerRetention({ stores, log }));
  const run = contained("ledger-retention", () => Promise.resolve().then(tick).catch((e) => log(`[ledger-retention] pass failed: ${String(e?.message || e).slice(0, 160)}`)));
  const first = setTimeout(run, firstMs); first.unref?.();
  const timer = setInterval(run, everyMs); timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
