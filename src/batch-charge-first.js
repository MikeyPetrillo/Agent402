// WHICH BUYERS' NEXT BATCHES ARE CHARGED FIRST. A batch that ran some of its
// inputs unpaid and then met a limit of ours is not its buyer's doing. Where
// its payment can be charged first (exact, a Tempo pull), the per-buyer guard
// does not count it; nor is it run unpaid again and again: for CHARGE_FIRST_MS
// the buyer's batches are charged after their first inputs (src/server.js
// settleFirstPlanFor). Any other payment is still counted. Shared across replicas where a Redis is set, else kept per process.
import { shared, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded } from "./shared-limits.js";

export const CHARGE_FIRST_MS = 30 * 60_000;
const KEYS_MAX = 5_000;
const CONTROL = "batch-charge-first";
const until = new Map(); // guard key -> when it lifts, oldest first

/** This buyer's batches are charged first from now on, for CHARGE_FIRST_MS. */
export function noteBatchChargeFirst(key, now = Date.now()) {
  if (!key) return;
  until.delete(key);
  until.set(key, now + CHARGE_FIRST_MS);
  if (until.size > KEYS_MAX) until.delete(until.keys().next().value);
  if (sharedLimitsEnabled()) void sharedWrite(CONTROL, shared.flagSet(CONTROL, key, now + CHARGE_FIRST_MS, { now })).catch(() => {});
}

/** Is this buyer's next batch charged first? A store that does not answer
 *  leaves this process's own note standing. */
export async function batchChargeFirstDue(key, now = Date.now()) {
  if (!key) return false;
  if ((until.get(key) || 0) > now) return true;
  if (!sharedLimitsEnabled()) return false;
  try {
    const r = await shared.flagGet(CONTROL, key, { now });
    if (!r.ok) { noteSharedLimitsDegraded(CONTROL, r); return false; }
    return r.until > now;
  } catch { return false; }
}
export function _batchChargeFirstResetForTest() { until.clear(); }
