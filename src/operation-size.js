// Whether a seller's OpenAPI operation reaches a container too large for its
// readers to take in one crawl step.
//
// The per-operation readers (the payment reader, resolveLocalRefs and the
// contract readers behind it, the probe-example readers) each run in one
// synchronous call. Their node budgets bound how far they descend, but each
// reads every key of every object, and every item of every array, it opens:
// one operation holding 600,000 keys inside the 12 MB OpenAPI cap held a single
// crawl step for about 600 ms. What they cost is set by the largest container
// they can open, so that is what is bounded here: an operation that reaches a
// container of more than OPERATION_CONTAINER_MAX entries (keys or items),
// through its own subtree or a same-document `$ref` it holds (followed as far
// as it leads), is oversized. The crawl reads nothing of it (no row, no
// payment signal, no probe example, no annotation scan) and says so
// (`operation-too-large`, src/x402-index.js: one line per document read and
// `operationsTooLarge` in the index block of /__operator/heap.json). Every
// other operation is read exactly as before. The document's own `paths` map is
// not an operation's container and is never counted.
//
// Deciding costs nothing for a document holding no such container: the
// off-loop builder lists them as it closes each one (src/crawl-parse.js
// builtLargeOf), and a document parsed in place (under the off-loop size, or
// one the parser child could not take) is scanned once, in steps. Only in a
// document that holds one is each operation walked, in steps, to see whether
// it reaches it; a reference target whose closure was read is remembered for
// the document, clean or reaching one, so a target is read about once
// however many operations name it.
import { builtLargeOf, ownNames, LARGE_CONTAINER_OVER } from "./crawl-parse.js";
import { lookupLocalRef } from "./openapi-deref.js";

// Measured 2026-12-14: the largest container any operation reaches, over the
// 35,468 operations of 141 real OpenAPI documents (138 sellers' documents of
// the index, read that day, Agent402's own at 5.5 MB, and two more), holds
// 4,128 entries (a seller's enum); Agent402's own operations reach 86. The cap
// is 7.9 times the largest seen.
export const OPERATION_CONTAINER_LARGEST_SEEN = 4128;
export const OPERATION_CONTAINER_MAX = LARGE_CONTAINER_OVER;
export const OPERATION_TOO_LARGE = "operation-too-large";
// Entries read between yields while scanning or walking.
const SIZE_STEP = 4096;

const docs = new WeakMap(); // doc -> { large: Set | null, verdicts, fine, bad }

/** The containers of more than OPERATION_CONTAINER_MAX entries in `doc` other
 *  than its `paths` map, as a Set, or null when it has none; scanned in steps
 *  when the builder did not list them. */
function* documentStateSteps(doc) {
  let state = docs.get(doc);
  if (state) return state;
  let listed = builtLargeOf(doc);
  if (listed === undefined) listed = yield* scanLargeSteps(doc);
  const paths = doc.paths;
  const large = listed.filter((c) => c !== paths);
  state = { large: large.length ? new Set(large) : null, verdicts: new WeakMap(), fine: new WeakSet(), bad: new WeakSet() };
  docs.set(doc, state);
  return state;
}
function* scanLargeSteps(doc) {
  const found = [], stack = [doc];
  let read = 0;
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v !== "object") continue;
    if (Array.isArray(v)) {
      if (v.length > OPERATION_CONTAINER_MAX) found.push(v);
      for (let i = 0; i < v.length; i++) { stack.push(v[i]); if (++read % SIZE_STEP === 0) yield; }
      continue;
    }
    const names = ownNames(v);
    if (names.length > OPERATION_CONTAINER_MAX) found.push(v);
    for (let i = 0; i < names.length; i++) { stack.push(v[names[i]]); if (++read % SIZE_STEP === 0) yield; }
  }
  return found;
}

/** As steps: whether `op` (an operation of `doc`) reaches a container of more
 *  than OPERATION_CONTAINER_MAX entries. Decided once per operation. */
export function* operationOversizedSteps(op, doc) {
  if (op === null || typeof op !== "object" || doc === null || typeof doc !== "object") return false;
  const state = yield* documentStateSteps(doc);
  if (state.large === null) return false;
  const known = state.verdicts.get(op);
  if (known !== undefined) return known;
  const over = yield* reachesLargeSteps(op, doc, state);
  state.verdicts.set(op, over);
  return over;
}

// A target's walk ends here (pushed below its subtree on the stack).
class TargetEnd { constructor(target) { this.target = target; } }

// A walk from one operation, following its references. A target whose whole
// closure has been read with nothing large in it is `fine` for the document,
// and one from which a large container was reached is `bad`; either ends the
// walk there. A target reached again while its own walk is still open (a
// cycle) cannot be called fine on its own when it ends: every target opened
// after it waits for the outer one (taintFrom).
function* reachesLargeSteps(op, doc, state) {
  const { large, fine, bad } = state;
  const seen = new Set(), open = [], openAt = new Map();
  let taintFrom = Infinity, read = 0;
  const stack = [op];
  const stop = () => { for (const t of open) bad.add(t); return true; };
  while (stack.length) {
    if (++read % SIZE_STEP === 0) yield;
    const v = stack.pop();
    if (v instanceof TargetEnd) {
      open.pop();
      openAt.delete(v.target);
      const at = open.length;
      if (at < taintFrom) fine.add(v.target);
      if (at + 1 === taintFrom) taintFrom = Infinity;
      continue;
    }
    if (v === null || typeof v !== "object") continue;
    if (large.has(v)) return stop();
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) { stack.push(v[i]); if (++read % SIZE_STEP === 0) yield; }
      continue;
    }
    if (Object.hasOwn(v, "$ref")) {
      const target = lookupLocalRef(doc, v.$ref);
      if (target !== null && typeof target === "object" && !fine.has(target)) {
        if (bad.has(target)) return stop();
        if (!seen.has(target)) {
          seen.add(target);
          openAt.set(target, open.length);
          open.push(target);
          stack.push(new TargetEnd(target), target);
        } else if (openAt.has(target)) {
          taintFrom = Math.min(taintFrom, openAt.get(target) + 1);
        }
      }
    }
    const names = ownNames(v);
    for (let i = 0; i < names.length; i++) { stack.push(v[names[i]]); if (++read % SIZE_STEP === 0) yield; }
  }
  for (const t of seen) fine.add(t);
  return false;
}
