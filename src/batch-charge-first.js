// WHICH BUYERS' NEXT BATCHES ARE CHARGED FIRST. A batch that ran some of its
// inputs unpaid and then met a limit of ours is not its buyer's doing. Where
// its payment can be charged first (exact, a Tempo pull), the per-buyer guard
// does not count it; nor is it run unpaid again and again: for CHARGE_FIRST_MS
// the buyer's batches are charged after their first input (src/server.js
// settleFirstPlanFor). Any other payment is still counted. Shared across replicas where a Redis is set, else kept per process.
import { shared, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded } from "./shared-limits.js";

export const CHARGE_FIRST_MS = 30 * 60_000;
const KEYS_MAX = 5_000;
const CONTROL = "batch-charge-first";
const until = new Map(); // guard key -> when it lifts, oldest first

function noteUntil(map, control, key, now) {
  if (!key) return;
  map.delete(key);
  map.set(key, now + CHARGE_FIRST_MS);
  if (map.size > KEYS_MAX) map.delete(map.keys().next().value);
  if (sharedLimitsEnabled()) void sharedWrite(control, shared.flagSet(control, key, now + CHARGE_FIRST_MS, { now })).catch(() => {});
}
// A store that does not answer leaves this process's own note standing.
async function dueIn(map, control, key, now) {
  if (!key) return false;
  if ((map.get(key) || 0) > now) return true;
  if (!sharedLimitsEnabled()) return false;
  try {
    const r = await shared.flagGet(control, key, { now });
    if (!r.ok) { noteSharedLimitsDegraded(control, r); return false; }
    return r.until > now;
  } catch { return false; }
}

/** This buyer's batches are charged first from now on, for CHARGE_FIRST_MS. */
export const noteBatchChargeFirst = (key, now = Date.now()) => noteUntil(until, CONTROL, key, now);
/** Is this buyer's next batch charged first? */
export const batchChargeFirstDue = (key, now = Date.now()) => dueIn(until, CONTROL, key, now);

// A batch refused uncharged after its first input had run: the buyer's next
// ones are charged before any input, so none runs unpaid again, and run whole.
const UP_FRONT = "batch-charge-up-front";
const upFront = new Map();
export const noteBatchChargeUpFront = (key, now = Date.now()) => noteUntil(upFront, UP_FRONT, key, now);
export const batchChargeUpFrontDue = (key, now = Date.now()) => dueIn(upFront, UP_FRONT, key, now);
export function _batchChargeFirstResetForTest() { until.clear(); upFront.clear(); }
