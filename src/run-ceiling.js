// A run's ceiling: the moment by which a caller needs a handler's upstream
// work to have ended, whatever each read's own timeout says.
//
// Two callers set it: the referral gate (src/referral-gate.js), which stops
// waiting for a tool at its deadline and must not leave the tool reading
// upstream after the buyer was told nothing was charged, a report product's
// run (src/report-deadline.js), whose one deadline ends every read and model
// call by the time its payment can still settle, and the direct routes'
// dispatcher for a request whose settleable window was presented (the
// connector's deadline, a short-lived payment's own expiry, a challenge's
// life: src/run-window-ceiling.js). Each runs the handler inside
// withRunCeiling(ms, fn); nested ceilings keep the earliest. A direct route
// with no presented window that is not a report runs with NO ceiling, and
// everything here is then a no-op: a read keeps its own timeout, its own
// error text and its own retries, unchanged. The chat gateway's
// fetchOpenRouter reads it too (capByCeiling, assertBeforeCeiling).
//
// Two kinds of code read the ceiling:
//   - a budgeted handler (src/upstream-deadline.js underBudget): its budget
//     becomes the smaller of its own and what the ceiling has left;
//   - a read with a fixed timeout of its own (safeFetch and the retry helper
//     in src/tools/fetch-guard.js, and the few sockets and bare fetches the
//     kits open): its timeout becomes the smaller of its own and what the
//     ceiling has left (capByCeiling), or it is ended when the ceiling passes
//     (atCeiling); the address guard's name lookup is capped the same way;
//     and nothing STARTS once the ceiling has passed: no request, no retry,
//     no connection (assertBeforeCeiling). A read the ceiling ended is a 504
//     (ceilingCutError), never an answer: a handler that turns a failed read
//     into a result checks the ceiling first.
//
// A tool definition whose EVERY upstream wait goes through one of those
// declares `endsAtCeiling: true` (markEndsAtCeiling): the gate serves it
// because its deadline really ends the tool's upstream work. The mark is a
// statement about the handler's code, so it is set next to that code, slug
// by slug, and never on a handler that opens a wait this module cannot end.
//
// No import: the fetch guard reads this module and imports nothing of the
// payment path.
import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage();

/** Run `fn` with a ceiling `ms` from now. Nested ceilings only ever shorten. */
export function withRunCeiling(ms, fn) {
  const endsAt = Date.now() + Math.max(1, Math.floor(Number(ms) || 1));
  const outer = store.getStore();
  return store.run({ endsAt: outer ? Math.min(outer.endsAt, endsAt) : endsAt }, fn);
}

/** Run `fn` with no ceiling: a read several callers share, which no one
 *  caller's deadline may cut. Each caller waits for it through waitToCeiling. */
export const withoutRunCeiling = (fn) => store.run(undefined, fn);

/** Wait for a shared read no longer than the current run's ceiling: past it,
 *  ceilingCutError(), and the read goes on for the others. */
export function waitToCeiling(promise) {
  if (ceilingPassed()) return Promise.reject(ceilingCutError());
  return new Promise((resolve, reject) => {
    const cancel = atCeiling(() => reject(ceilingCutError()));
    promise.then(resolve, reject).finally(cancel);
  });
}

/** Milliseconds the current run's ceiling has left (may be negative); Infinity with no ceiling. */
export function ceilingLeftMs() {
  const c = store.getStore();
  return c ? c.endsAt - Date.now() : Infinity;
}

/** True once the current run's ceiling has passed (never, with no ceiling).
 *  A timer set to what the ceiling had left (capByCeiling, atCeiling) can fire
 *  a millisecond or two before the ceiling by the wall clock, and the read it
 *  ended was ended by the ceiling all the same: the last CEILING_TIMER_SLACK_MS
 *  count as passed, so that read is a 504 and never an answer. */
export const CEILING_TIMER_SLACK_MS = 2;
export const ceilingPassed = () => ceilingLeftMs() <= CEILING_TIMER_SLACK_MS;

/** The error of a read that the run's ceiling ended, or that could not start
 *  because the ceiling had passed: a 504, never an answer. Only ever thrown
 *  inside a run with a ceiling. */
export function ceilingCutError() {
  return Object.assign(new Error("The run's time limit passed before this read could finish, so the call was not completed"), { statusCode: 504, ceilingCut: true });
}
/** Throw ceilingCutError() once the ceiling has passed: before a read, a
 *  retry or a connection starts. A no-op with no ceiling. */
export function assertBeforeCeiling() {
  if (ceilingPassed()) throw ceilingCutError();
}

/** A read's timeout under the ceiling: `ms` itself with no ceiling, else the
 *  smaller of `ms` and what is left (at least 1 ms, so a timer still fires). */
export function capByCeiling(ms) {
  const left = ceilingLeftMs();
  return left === Infinity ? ms : Math.max(1, Math.floor(Math.min(Number(ms), left)));
}

/** Run `fn`, an upstream call with its body read, as one the ceiling ends:
 *  it does not start past the ceiling, and a failure once the ceiling has
 *  passed is the ceiling's 504 (a 4xx it answered stands). With no ceiling,
 *  `fn` as it is. */
export async function endedByCeiling(fn) {
  assertBeforeCeiling();
  try { return await fn(); } catch (e) {
    if (ceilingPassed() && !(e?.statusCode >= 400 && e.statusCode < 500)) throw ceilingCutError();
    throw e;
  }
}

/** Call `end` when the current run's ceiling passes (at once if it has).
 *  Returns a function that cancels the call; a no-op pair with no ceiling. */
export function atCeiling(end) {
  const left = ceilingLeftMs();
  if (left === Infinity) return () => {};
  const timer = setTimeout(() => { try { end(); } catch { /* ending a wait never throws out */ } }, Math.max(1, Math.floor(left)));
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Declare, on the tool definitions `tools` whose slug is in `slugs`, that
 *  every upstream wait of the handler ends at the run's ceiling. Returns the
 *  slugs named that were not found (a kit's own check). */
export function markEndsAtCeiling(tools, slugs) {
  const want = new Set(slugs);
  for (const t of tools) if (t && want.has(t.slug)) { t.endsAtCeiling = true; want.delete(t.slug); }
  return [...want];
}
