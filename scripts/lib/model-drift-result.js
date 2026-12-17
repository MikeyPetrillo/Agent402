// The model-drift guard's result and the workflow's paging decision
// (scripts/test-gateway-model-ids.js, scripts/model-drift-page.js,
// .github/workflows/model-drift.yml).
//
// A cost row that sits above the live price (the guard's rule 4b, stale high)
// moves with every upstream repricing, so it pages only when two runs in a row
// end with it as the ONLY failure. Every other failure (a row under the live
// price, a dead id, a blind read, a catalog that cannot be read) pages at once.
//
// Exit codes: 0 clean, 3 stale high only, anything else a failure that pages.

/** The guard's exit code when the only failing assertions are rule 4b's. */
export const STALE_HIGH_ONLY_EXIT = 3;
/** The fixed line the guard prints on that result (no id, no number). */
export const STALE_HIGH_ONLY_MARKER = "guard-result=stale-high-only";
/** The fixed line naming providers the guard had no input for, so a run that
 *  checked less than it should never reads as a whole one ("" when none). */
export const SKIPPED_MARKER = "guard-skipped=";
export const skippedLine = (names) => (names?.length ? `${SKIPPED_MARKER}${[...new Set(names)].join(",")}` : "");
/** What the direct upstream's two inputs say: "check", "skip" (neither is set) or "half" (one is missing: a failure). */
export function directUpstreamInputs(env = process.env) {
  const set = ["DIRECT_UPSTREAM_URL", "DIRECT_UPSTREAM_MODELS"].filter((k) => String(env[k] || "").trim()).length;
  return set === 2 ? "check" : set === 0 ? "skip" : "half";
}
/** A previous result older than this is not read as the previous run's (two 6-hour intervals plus slack). */
export const PREVIOUS_MAX_AGE_MS = 13 * 3600_000;

/** The guard's exit code from its failure counts: all of them, and those that are rule 4b's. */
export function guardExitCode({ failed, staleHighFailed = 0 }) {
  if (!Number.isInteger(failed) || failed < 0 || !Number.isInteger(staleHighFailed) || staleHighFailed < 0) return 1;
  if (failed === 0) return 0;
  return staleHighFailed === failed ? STALE_HIGH_ONLY_EXIT : 1;
}

/** The word a run keeps for the next one: clean, stale-high-only or failed. */
export function resultWord(exit) {
  const code = String(exit ?? "").trim();
  if (code === "0") return "clean";
  if (code === String(STALE_HIGH_ONLY_EXIT)) return "stale-high-only";
  return "failed";
}

/**
 * The previous run's word from its saved state, or "unreadable" when the
 * state is missing, malformed, from the future or older than maxAgeMs.
 */
export function previousWord(state, { now = Date.now(), maxAgeMs = PREVIOUS_MAX_AGE_MS } = {}) {
  if (!state || typeof state !== "object") return "unreadable";
  const { result, at } = state;
  if (!["clean", "stale-high-only", "failed"].includes(result)) return "unreadable";
  if (!Number.isFinite(at) || at > now + 60_000 || now - at > maxAgeMs) return "unreadable";
  return result;
}

/**
 * What the issue step does: "close" on a clean run, "warn" on a first
 * stale-high-only run (the issue is left as it is), "page" otherwise. A
 * previous result that cannot be read pages (fail closed).
 */
export function pageDecision({ exit, previous }) {
  const word = resultWord(exit);
  if (word === "clean") return "close";
  if (word === "stale-high-only" && previous !== "stale-high-only" && previous !== "unreadable") return "warn";
  return "page";
}
