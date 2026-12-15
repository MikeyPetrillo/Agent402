// One deadline per report run.
//
// A report product (the research, dossier, fund, domain, token, recall,
// contractor, insider, filing, ticker-pack and LinkedIn kits) makes several
// paid model calls in sequence, each with a per-call timeout. Summed, those
// timeouts ran past both the run time the route publishes (EVM_RUN_SECONDS,
// src/evm-validity.js) and the life of the buyer's payment: a run that ends
// after the authorization stopped being settleable cannot be charged, and the
// model calls it made were paid for nothing.
//
// So a report run started by the route dispatcher (server.js) gets ONE
// deadline when its handler starts:
//
//   min(start + (run seconds - SETTLE_MARGIN_SECONDS),
//       start + evmCredentialBudgetMs(req))         when the request has one
//
// evmCredentialBudgetMs reads the request's settleable window: an EVM
// authorization's validBefore, or a window a gate presented
// (presentRunWindow: a Tempo pull challenge, the connector's own deadline),
// less the settle margin. The deadline is carried two ways:
//   - as the run's ceiling (src/run-ceiling.js), so every read and every model
//     call (fetchOpenRouter caps its timeout by it and starts nothing once it
//     has passed) ends by it;
//   - as this module's own scope, read by the report kits through
//     reportStepMs / assertReportStepFits / reportTimeLeftMs: a paid model call
//     is not started when the time left is below a useful step for it, and the
//     synthesis' length re-run is skipped when the time left cannot hold it.
// A call refused here is a 504 before any request leaves (and before the
// settle point, so an armed settle-first run is not settled for it); the run
// answers >= 400 and is not charged.
//
// Outside a report run (every other route, the card door and the monitor
// scheduler, which are paid before the run) nothing here applies: the time
// left reads Infinity and every helper returns its input.
import { AsyncLocalStorage } from "node:async_hooks";
import { withRunCeiling } from "./run-ceiling.js";
import { evmRunSecondsFor, evmCredentialBudgetMs, SETTLE_MARGIN_SECONDS } from "./evm-validity.js";
import { ATTRIBUTION, KIND } from "./upstream-deadline.js";

/** The least time a paid model call of a report is started with. */
export const REPORT_MIN_STEP_MS = 15_000;
let testStepMs = null;
/** Tests only: a flat least step in place of the rule below, so a suite can
 *  drive a whole run under a deadline of a second or two. null restores it. */
export function setReportMinStepForTest(ms) { testStepMs = ms == null ? null : Math.max(1, Number(ms) || 1); }

const scope = new AsyncLocalStorage();

/**
 * Milliseconds from `nowMs` to this run's deadline, or null when no bound
 * applies (no run seconds for the slug and no settleable window). May be zero
 * or negative: the window already passed.
 */
export function reportDeadlineMs(req, slug, { nowMs = Date.now() } = {}) {
  const run = Number(evmRunSecondsFor(slug)) || 0;
  const own = run > 0 ? (run - SETTLE_MARGIN_SECONDS) * 1000 : null;
  let credential = null;
  try { credential = req && typeof req === "object" && req.headers ? evmCredentialBudgetMs(req, { nowMs }) : null; } catch { credential = null; }
  if (own == null && credential == null) return null;
  if (own == null) return credential;
  if (credential == null) return own;
  return Math.min(own, credential);
}

/** Run `fn` under this run's report deadline (a no-op when none applies). */
export function withReportDeadline(req, slug, fn, { nowMs = Date.now() } = {}) {
  const ms = reportDeadlineMs(req, slug, { nowMs });
  if (ms == null) return fn();
  const endsAt = nowMs + ms;
  const outer = scope.getStore();
  const own = { endsAt: outer ? Math.min(outer.endsAt, endsAt) : endsAt, slug };
  return scope.run(own, () => withRunCeiling(Math.max(1, own.endsAt - Date.now()), fn));
}

/** Milliseconds the current report run has left; Infinity outside one. */
export function reportTimeLeftMs() {
  const s = scope.getStore();
  return s ? s.endsAt - Date.now() : Infinity;
}

/** The least time a call with its own `timeoutMs` is started with: a quarter
 *  of its timeout, never under REPORT_MIN_STEP_MS, never over the timeout. */
export function minStepFor(timeoutMs) {
  const t = Number(timeoutMs) > 0 ? Number(timeoutMs) : REPORT_MIN_STEP_MS;
  if (testStepMs != null) return Math.min(t, testStepMs);
  return Math.min(t, Math.max(REPORT_MIN_STEP_MS, Math.round(t / 4)));
}

/** The 504 of a step the run has no time left for. Nothing was sent. */
export function reportOutOfTimeError() {
  return Object.assign(new Error("This report ran out of its time limit before its next model step could finish, so the step was not started"), {
    statusCode: 504, attribution: ATTRIBUTION.OURS, hint: KIND.OUR_DEADLINE, reportOutOfTime: true,
  });
}

/** Throw reportOutOfTimeError when the run has less than a useful step left
 *  for a call whose own timeout is `timeoutMs`. A no-op outside a report run. */
export function assertReportStepFits(timeoutMs) {
  if (reportTimeLeftMs() < minStepFor(timeoutMs)) throw reportOutOfTimeError();
}

/** A step's timeout inside the run: `timeoutMs` held to what is left, after
 *  assertReportStepFits. Returns `timeoutMs` outside a report run. */
export function reportStepMs(timeoutMs) {
  assertReportStepFits(timeoutMs);
  const left = reportTimeLeftMs();
  return left === Infinity ? timeoutMs : Math.max(1, Math.floor(Math.min(Number(timeoutMs) || left, left)));
}
