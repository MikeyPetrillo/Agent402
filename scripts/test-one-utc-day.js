// scripts/lib/one-utc-day.js: a counted span is moved past a UTC midnight that
// falls inside it, and starts at once otherwise. Offline, with a fake clock.
//
//   node scripts/test-one-utc-day.js
import { oneUtcDay, msToUtcMidnight, DAY_MS, MAX_SPAN_MS } from "./lib/one-utc-day.js";

let pass = 0;
const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } pass++; };
const MID = Date.UTC(2026, 11, 16);
const run = async (at, span) => {
  let t = at; const slept = [], said = [];
  const waited = await oneUtcDay(span, { now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; }, log: (m) => said.push(m) });
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  return { waited, slept, said, start: t, sameDay: day(t) === day(t + span) };
};

ok(msToUtcMidnight(MID - 1) === 1 && msToUtcMidnight(MID) === DAY_MS && msToUtcMidnight(MID + 5) === DAY_MS - 5, "the time to the next UTC midnight");
// The failing case: records two seconds before midnight and the read after it.
const near = await run(MID - 2_000, 60_000);
ok(near.waited === 3_000 && near.slept.length === 1 && near.start === MID + 1_000 && near.sameDay && /UTC midnight/.test(near.said[0] || ""), `a midnight inside the span is waited out and the span lands on the new day (${JSON.stringify(near)})`);
// Control: a span that ends before midnight starts at once, with no wait and no line.
const far = await run(MID - 61_000, 60_000);
ok(far.waited === 0 && far.slept.length === 0 && far.said.length === 0 && far.sameDay, "control: a span that ends before midnight starts at once");
const exact = await run(MID - 60_000, 60_000);
ok(exact.waited === 61_000 && exact.sameDay, "a span that would end on midnight itself waits too");
ok((await run(MID, 60_000)).waited === 0, "control: at midnight the whole day is ahead");
for (const bad of [0, -1, NaN, MAX_SPAN_MS + 1, Infinity, "60"]) {
  let e = null; try { await oneUtcDay(bad, { now: () => MID - 1, sleep: async () => {} }); } catch (x) { e = x; }
  ok(e instanceof RangeError, `a span of ${String(bad)} is refused`);
}
console.log(`one UTC day: ${pass} checks passed`);
