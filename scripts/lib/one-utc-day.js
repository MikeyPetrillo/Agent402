// A check that reads a count under the UTC day it was made in, where the test
// cannot pin the clock the counting code reads (a server run as a child, a
// module that reads Date.now() itself), runs its counted span inside one UTC
// day. The products' day is the UTC date of each record, so a record made
// after midnight belongs to the new day; a span that straddled midnight would
// read the earlier records under one day and the later ones under the next.
// Called before the span, oneUtcDay(spanMs) waits out a UTC midnight that
// falls within spanMs, and returns at once otherwise. Where the clock can be
// pinned (a `now` option), pin it and read the record's own day instead.
//
//   await oneUtcDay(120_000);   // the next two minutes stay on one UTC day
export const DAY_MS = 86_400_000;
/** The most a span may claim: a span this long is not a test's. */
export const MAX_SPAN_MS = 15 * 60_000;

/** Milliseconds from `now` to the next UTC midnight (a full day at midnight itself). */
export const msToUtcMidnight = (now) => DAY_MS - (((now % DAY_MS) + DAY_MS) % DAY_MS);

/** Wait out a UTC midnight within `spanMs` of now; resolves to the ms waited (0 when none). */
export async function oneUtcDay(spanMs, { now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = (m) => console.log(m) } = {}) {
  if (!(Number.isFinite(spanMs) && spanMs > 0 && spanMs <= MAX_SPAN_MS)) throw new RangeError(`oneUtcDay: a span from 1 ms to ${MAX_SPAN_MS} ms, not ${spanMs}`);
  const left = msToUtcMidnight(now());
  if (left > spanMs) return 0;
  const wait = left + 1_000;
  log(`one UTC day: waiting ${Math.ceil(wait / 1000)} s for UTC midnight to pass, so the next ${Math.ceil(spanMs / 1000)} s of checks count under one UTC day`);
  await sleep(wait);
  return wait;
}
