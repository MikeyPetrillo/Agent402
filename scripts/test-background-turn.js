// The seller index's background passes share one event-loop turn
// (src/x402-index.js, bgSliceUntil): the row text sharing, the route index
// drain and the store-time serve prewarm each run in setImmediate slices, and
// every slice queued before the loop's check phase runs in that same phase.
// Each pass used to take its own slice length (12, 4 and 4 ms), so a store of
// a large seller ran them back to back in one turn: 14 to 17 ms of thread CPU
// locally and 19.5 ms on CI against a 20 ms turn bound (2026-12-12).
//
// Read on a stepping clock, so the figure is the code's, not the host's:
// every performance.now() read advances the clock STEP_MS past the real one,
// and a turn is measured by those steps alone (the reads its slices made), so
// what the slices together allowed themselves is read whatever the machine
// does. The bound is the
// shared turn plus each other pass's floor plus one unit of work past its
// deadline, never the sum of the passes' own slices. Every pass must still
// finish (no pass waits behind another for good).
import "./lib/offline-stores.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const IX = await import("../src/x402-index.js");
// Read with a default, so a tree without the shared turn is still measured
// (and fails the bound below) rather than stopping at the import.
const BG_TURN_LIMITS = IX.BG_TURN_LIMITS || { turnMs: 8, minSliceMs: 1 };
ok(IX.BG_TURN_LIMITS && BG_TURN_LIMITS.turnMs <= 8 && BG_TURN_LIMITS.minSliceMs >= 0.5 && BG_TURN_LIMITS.minSliceMs <= 2, `the background passes share a turn of at most 8 ms, with a floor per slice (${JSON.stringify(BG_TURN_LIMITS)})`);

const O = "https://shared-turn-seller.example";
const names = (i) => Array.from({ length: 48 }, (_, j) => `field${i}x${j}Name`);
const ROWS = 1500;
const tools = Array.from({ length: ROWS }, (_, i) => ({
  seller: O, method: "POST", route: `/v1/op${i}`, slug: `op${i}`, name: `Operation ${i}`,
  description: `Reads one record ${i} and answers JSON with its fields, its dates and its source.`,
  category: "utility", tags: ["records", `t${i % 7}`], price: "$0.01", networks: ["eip155:8453"],
  payToByNetwork: { "eip155:8453": "0x" + "22".repeat(20) }, payToSourceByNetwork: { "eip155:8453": "live" },
  extra: { query: names(i).slice(0, 24), body: names(i).slice(24) },
}));

const STEP_MS = 0.25;
const realNow = performance.now.bind(performance);
let extra = 0;
const turns = [];
let on = true;
// Install the stepping clock, then store: the store queues the sharing, the
// drain and the prewarm, and the beat reads each turn's length on that clock.
performance.now = () => { extra += STEP_MS; return realNow() + extra; };
try {
  // A turn's length is the clock's steps inside it only (the reads its slices
  // made), so the host's own speed or load adds nothing to the reading.
  let last = extra;
  const beat = () => { const t = extra; turns.push(t - last); last = t; if (on) setImmediate(beat); };
  setImmediate(beat);
  IX._cacheForTests().set(O, { manifest: { name: "Shared turn" }, tools, fetchedAt: Date.now(), error: null, originResponded: true, history: [1, 1, 1] });
  const deadline = realNow() + 60_000;
  const idle = () => { const s = IX._routeIndexStatsForTest(); return !s.pending && !s.partial; };
  await IX._internSettledForTests();
  await IX.servePrewarmIdle();
  while (!idle() && realNow() < deadline) await new Promise((r) => setImmediate(r));
  ok(idle(), "every pass finished: the sharing settled, the prewarm is idle and the route index drained the seller");
} finally {
  on = false;
  performance.now = realNow;
}
const worst = turns.reduce((m, t) => (t > m ? t : m), -Infinity);
// The shared turn, one floor for each of the two other passes, and a margin
// for the work a pass does past its deadline before it next reads the clock
// (on this clock, the reads inside one unit) and the beat's own reads.
const bound = BG_TURN_LIMITS.turnMs + 2 * BG_TURN_LIMITS.minSliceMs + 3;
const sorted = [...turns].sort((a, b) => b - a);
ok(turns.length > 20 && worst <= bound, `no turn's slices together ran past ${bound} ms on a clock that steps ${STEP_MS} ms a read (worst ${worst.toFixed(1)} ms; next ${sorted.slice(1, 4).map((x) => x.toFixed(1)).join(", ")}; ${turns.length} turns)`);
// Control: the passes did overlap (some turn ran past one pass's floor on
// work queued by the store), so the bound above was met by sharing, not by
// the passes having run one after another.
ok(sorted[0] > BG_TURN_LIMITS.turnMs - 1, `control: the store's passes filled a whole shared turn at least once (${sorted[0].toFixed(1)} ms)`);

// A slice's deadline is read against the clock when the slice starts: never
// more than a turn past it, whatever the open turn was given. A turn opened
// while performance.now read a minute ahead (a stepping clock, as the stall
// suite installs) and still open once the clock is put back gave the next
// slice that minute, and the route index drain held the loop 70 ms of an
// unrelated scan (scripts/test-offload-stalls.js, the solana payTo scan).
{
  await new Promise((r) => setTimeout(r, 5)); // the turns above are closed
  const AHEAD = 60_000;
  performance.now = () => realNow() + AHEAD;
  let opened;
  try { opened = IX._bgSliceUntilForTest() - realNow(); } finally { performance.now = realNow; }
  const left = IX._bgSliceUntilForTest() - realNow(); // same turn: its timer has not run
  ok(opened > AHEAD, `control: the turn opened on the moved clock was given its deadline on that clock (${Math.round(opened)} ms past the real one)`);
  ok(left <= BG_TURN_LIMITS.turnMs + 1, `a slice of that turn after the clock is put back ends within a turn of the clock (${left.toFixed(1)} ms; bound ${BG_TURN_LIMITS.turnMs + 1} ms)`);
}

console.log(`\ntest-background-turn: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
