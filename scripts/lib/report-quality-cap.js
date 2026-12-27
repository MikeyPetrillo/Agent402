// The spend cap of one report-quality run (scripts/report-quality-audit.mjs).
//
// A report's ceiling is its list price, or its tier's own upstream cap when
// that is higher: the server holds each report's upstream spend under the
// tier's cap, and every tier is priced above it, so the list price bounds
// what one graded report can cost us. Reports are taken in order; one whose
// ceiling would take the run past the cap is left out (and so is one with no
// known price), and the run says so and fails, so a capped report never reads
// as a graded one. No cap given: every report runs, as before.

/** The cap a run was given: null (none), a number above 0 and at most 25, or
 *  an Error to stop on (a value that is set and is not such a number). */
export function readCap(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  if (!/^\d+(\.\d+)?$/.test(s) || !(n > 0) || n > 25) return new Error(`the report-quality spend cap must be a USD amount above 0 and at most 25 (got "${s.slice(0, 20)}")`);
  return n;
}

/** One report's ceiling in USD, or null when its price is not known. */
export function ceilingOf(exp) {
  const price = Number(exp?.price), cap = Number(exp?.cap);
  if (!(price > 0)) return null;
  return Number.isFinite(cap) && cap > price ? cap : price;
}

/**
 * Which reports a run makes under a cap.
 * @returns {{ run: object[], capped: {slug:string, why:string}[], boundUsd: number }}
 */
export function planUnderCap(subjects, expectationsFor, capUsd) {
  const run = [], capped = [];
  let bound = 0;
  for (const s of subjects) {
    const c = ceilingOf(expectationsFor(s.slug));
    if (capUsd === null) { run.push(s); bound += c || 0; continue; }
    if (c === null) { capped.push({ slug: s.slug, why: "no list price known, so no ceiling" }); continue; }
    // Cents, so 0.60 + 0.85 + 1.10 is not held to a float's rounding.
    if (Math.round((bound + c) * 100) > Math.round(capUsd * 100)) { capped.push({ slug: s.slug, why: `its ceiling of $${c.toFixed(2)} would take the run past the cap of $${capUsd.toFixed(2)} ($${bound.toFixed(2)} so far)` }); continue; }
    run.push(s);
    bound += c;
  }
  return { run, capped, boundUsd: Number(bound.toFixed(2)) };
}
