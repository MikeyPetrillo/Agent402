// The spending cap and the pass floor of one golden run of /api/decide
// (scripts/decide-golden-eval.mjs).
//
// The decision service meters every model call and keeps each decision's cost
// for its operator (POST /internal/decision-cost, token-gated). A capped run
// reads that figure after each decision. Where a figure is not whole (a call
// that timed out after it was sent, a model that reports no cost, no answer
// from the meter) the decision counts at its ceiling, never at nothing. The
// next task is asked only while what is counted plus one more ceiling fits
// the cap, so the run stops under it. A task the cap left out fails the run:
// it never reads as graded.
//
// The upstream key's own spending limit stands behind this count.

/** The most one decision is taken to cost, in USD. An allowance for every call
 *  a plan can make, retries, fallbacks and one re-plan included; never an
 *  estimate of what one costs. */
export const DECISION_CEILING_USD = 0.2;

/** The cap a run was given: null (none), a number above 0 and at most 10, or
 *  an Error to stop on. */
export function readGoldenCap(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return /^\d+(\.\d+)?$/.test(s) && n > 0 && n <= 10 ? n : new Error(`the golden run's spending cap must be a USD amount above 0 and at most 10 (got "${s.slice(0, 20)}")`);
}

/** The pass floor in percent: null (none), 1 to 100, or an Error. */
export function readPassFloor(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return /^\d+(\.\d+)?$/.test(s) && n >= 1 && n <= 100 ? n : new Error(`the golden run's pass floor must be a percentage from 1 to 100 (got "${s.slice(0, 20)}")`);
}

// An attempt the upstream refused, or one never sent: nothing was billed. Any
// other attempt with no answer (a timeout, a dropped connection) may have been.
const UNBILLED = /^(http_\d{3}|failed|skipped_[a-z_]+)$/;
const accounted = (c) => c?.stage === "embed_query" || UNBILLED.test(String(c?.outcome))
  || (c?.outcome === "ok" ? Number.isFinite(c.costUsd) : c?.outcome === "unparseable" && c.costUsd > 0);
/** What one decision counts for: its metered cost when every call in it is
 *  accounted for, else the ceiling (or the metered part, if that is more). */
export function countedCostUsd(cost) {
  if (!cost || typeof cost !== "object" || !Array.isArray(cost.calls)) return DECISION_CEILING_USD;
  const metered = Number(cost.modelUsd);
  const whole = Number.isFinite(metered) && metered >= 0 && cost.modelUsdUnknown !== true
    && cost.calls.every(accounted);
  return whole ? metered : Math.max(DECISION_CEILING_USD, Number.isFinite(metered) ? metered : 0);
}

/** May one more decision be asked under the cap? */
export const fitsCap = (countedUsd, capUsd) => capUsd === null || countedUsd + DECISION_CEILING_USD <= capUsd + 1e-9;

/** Why a run fails, or [] for a clean one. */
export function goldenProblems({ tasks, asked, passed, floorPct }) {
  const out = [];
  if (!(tasks > 0)) return ["no task was asked for"];
  if (asked < tasks) out.push(`the spending cap stopped the run: ${tasks - asked} of ${tasks} tasks were not asked`);
  if (floorPct !== null && (passed / tasks) * 100 < floorPct) out.push(`${passed} of ${tasks} tasks passed, under the floor of ${floorPct}%`);
  return out;
}
