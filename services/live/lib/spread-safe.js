// Max, min and push over a list of any length. A spread into a call
// (Math.max(...list), out.push(...list)) puts every element on the call stack
// and throws a RangeError once the list reaches roughly a hundred thousand
// elements, so a list that grows with data (ledger rows, sales, entries,
// watched sets) is read with these loops instead. Each gives the same answer
// as the spread form: maxOf([]) is -Infinity and minOf([]) is Infinity, as
// Math.max() and Math.min() are; values are compared by Math.max and Math.min
// themselves, so coercion and NaN behave the same. Held equal to the copies in
// mcp/, services/live/lib/ and scripts/lib/ by
// scripts/test-no-unbounded-spread.js.

/** Math.max over an iterable, without spreading it. */
export function maxOf(list) {
  let m = -Infinity;
  for (const v of list) m = Math.max(m, v);
  return m;
}

/** Math.min over an iterable, without spreading it. */
export function minOf(list) {
  let m = Infinity;
  for (const v of list) m = Math.min(m, v);
  return m;
}

/** target.unshift(...list) without spreading: the list first, in order, then
 *  what the target held; returns the new length. */
export function unshiftAll(target, list) {
  const rest = target.splice(0);
  for (const v of list === target ? rest : list) target.push(v);
  for (const v of rest) target.push(v);
  return target.length;
}

/** target.push(...list) without spreading: appends in order, returns the new length. */
export function pushAll(target, list) {
  // A list that is the target itself is read as it stood (an array literal
  // copy holds no call stack), so the loop ends.
  for (const v of list === target ? [...target] : list) target.push(v);
  return target.length;
}
