// One tool running another tool's handler in process, for the caller's one
// payment (a pack's step, a bundle's leg, a report's data read, a summary's
// model call). Every such call in src/tools goes through innerTool(def), so
// there is one place that knows which tool is about to run inside which.
//
// The credits gate refuses a tool before any hold when the holder's "May not
// buy" list ticks the topic of a tool it DECLARES it runs
// (src/credits-categories.js). This module is the net under that list: a
// credits-paid call from a balance with topics ticked runs inside
// runWithTicked, and an inner tool in a ticked topic that reaches here was
// not declared (or was chosen mid-run). It is not run: the call throws, the
// run is marked, and the gate releases the hold whatever the answer's status
// (src/credits.js), so the buyer is never charged for it.
//
// No scope (any other payment, a key with nothing ticked, a test, a worker)
// is one AsyncLocalStorage read and nothing else. No imports from the
// catalog, so any kit can import it without a cycle.
// scripts/test-inner-tools.js holds src/tools to the helper and to the list.
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage();

/** Run `fn` as a credits-paid call of `outer` whose balance ticks `ticked`
 *  (category keys). `alsoOf(slug)` answers the topics a tool counts under
 *  beside its filed one. `state.blocked` gains { outer, inner, category } when an
 *  inner tool in a ticked topic was stopped. */
export function runWithTicked({ outer, ticked, state, log = console.log, alsoOf = null }, fn) {
  if (!Array.isArray(ticked) || !ticked.length) return fn();
  return scope.run({ outer: String(outer || ""), ticked: new Set(ticked), state: state || {}, log, alsoOf: typeof alsoOf === "function" ? alsoOf : null }, fn);
}

/** Thrown in place of running an inner tool in a ticked topic. */
export const INNER_BLOCKED_CODE = "category_blocked";

function check(def) {
  const s = scope.getStore();
  if (!s || !def || def.slug === s.outer) return;
  // The topic the tool is filed under, then those it also counts under for
  // this list (`alsoOf(slug)`, src/credits-categories.js creditsAlsoCountsUnder).
  let also = [];
  try { also = s.alsoOf ? s.alsoOf(def.slug) || [] : []; } catch { also = []; }
  const category = [typeof def.category === "string" ? def.category : "", ...also].find((c) => c && s.ticked.has(c)) || "";
  if (!category) return;
  if (!s.state.blocked) {
    s.state.blocked = { outer: s.outer, inner: String(def.slug || ""), category };
    try { s.log(`[credits] undeclared inner tool blocked: ${s.outer} tried to run ${def.slug} (topic ${category}), which the balance's May not buy list ticks; stopped`); } catch { /* a log line never breaks a call */ }
  }
  throw Object.assign(new Error(`This tool runs ${def.slug}, which is in a topic the "May not buy" list on this balance blocks, so it was stopped. Nothing was charged for this call. Change the list on the balance page.`), { statusCode: 403, code: INNER_BLOCKED_CODE, category, blockedTool: String(def.slug || ""), innerToolBlocked: true });
}

/** The handler of `def` as another tool runs it: the same call, checked
 *  first. `fn` is given where the caller runs the tool's work through a
 *  function of its own (a handler built per tier) and not `def.handler`. */
export function innerTool(def, fn = null) {
  return function runInnerTool(...args) {
    check(def);
    return fn ? fn.apply(this, args) : def.handler(...args);
  };
}
