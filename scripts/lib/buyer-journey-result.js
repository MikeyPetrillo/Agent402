// The weekly buyer-journey check's result and its paging rule
// (scripts/buyer-journey.js, scripts/buyer-journey-page.js,
// .github/workflows/buyer-journey.yml). No dependencies: the page job reads it
// with the runner's own node and no install.
//
// A run's result is the names of the steps that failed (from STEPS, nothing
// else) and one word for the payment step. The rule:
//   - a payment step that failed pages on this run (money);
//   - a run with no failed step closes the issue;
//   - any other failed step pages when the same step also failed on the
//     previous run, and warns (leaves an open issue as it is) the first time;
//   - a result that cannot be read, or a previous result that is missing,
//     unreadable or older than PREVIOUS_MAX_AGE_MS, pages (fail closed).
// No route, page, figure or reason is part of a result: those stay in the
// run log.

/** The journey's steps, in the order they run. */
export const STEPS = Object.freeze(["pages", "snippets", "payments", "search"]);
/** The payment step's words: paid and checked, failed, or not run (no key, or a keep-alive pass held the wallet). */
export const PAYMENT_WORDS = Object.freeze(["ok", "failed", "skipped"]);
/** Two weekly intervals and a day: a previous result older than this is not the previous run's. */
export const PREVIOUS_MAX_AGE_MS = 15 * 24 * 3600 * 1000;

/** A result from its parts (a comma list of step names and the payment
 *  word, as a job output gives them), or null when either is not one this
 *  check writes. */
export function readResult({ failed, payment } = {}) {
  const list = String(failed ?? "").trim();
  if (list && !/^[a-z]+(,[a-z]+)*$/.test(list)) return null;
  const names = list ? list.split(",") : [];
  if (names.some((n) => !STEPS.includes(n)) || new Set(names).size !== names.length) return null;
  const word = String(payment ?? "").trim();
  if (!PAYMENT_WORDS.includes(word)) return null;
  // A failed payment step is always named, so the two parts never disagree.
  if ((word === "failed") !== names.includes("payments")) return null;
  return { failed: STEPS.filter((s) => names.includes(s)), payment: word };
}

/** The previous run's saved result ({ v, at, failed, payment }), or null when
 *  it is missing, unreadable, from the future or older than the window. */
export function previousResult(state, { now = Date.now(), maxAgeMs = PREVIOUS_MAX_AGE_MS } = {}) {
  if (!state || typeof state !== "object" || state.v !== 1) return null;
  const at = Number(state.at);
  if (!Number.isFinite(at) || at > now || now - at > maxAgeMs) return null;
  const r = readResult({ failed: Array.isArray(state.failed) ? state.failed.join(",") : "\u0000", payment: state.payment });
  return r ? { ...r, at } : null;
}

/** The saved form of a result, for the next run. */
export const savedResult = (result, now = Date.now()) => ({ v: 1, at: now, failed: [...result.failed], payment: result.payment });

/** "close", "warn" or "page" for this run's result against the previous one. */
export function pageDecision({ current, previous }) {
  if (!current) return "page";
  if (current.payment === "failed") return "page";
  if (!current.failed.length) return "close";
  if (!previous) return "page";
  return current.failed.some((s) => previous.failed.includes(s)) ? "page" : "warn";
}
