// Wait for the route index to finish what it was given (nothing pending, no
// entry part indexed, no compaction running), bounded by the clock, never by
// a count of turns. The drain waits on the listing screen's pool for an
// entry's rows (the injection offload): a cold worker's first job takes as
// long as the worker's boot and compile, which a count of turns measures on
// a fast machine only, so a slow runner ran out of turns mid-wait and read a
// half-done index as a wrong count. The bound is past the offload's own give
// up (INJECTION_WAIT_MS, 20 s by default), after which the rows are read
// inline. Answers { stats, settled, ms }: a caller asserts `settled`.
export async function routeIndexSettled(xi, { maxMs = 60_000, rebuilding = true } = {}) {
  const t0 = performance.now();
  await new Promise((r) => setTimeout(r, 5));
  for (;;) {
    const s = xi._routeIndexStatsForTest();
    if (!s.pending && !s.partial && (!rebuilding || !s.rebuilding)) return { stats: s, settled: true, ms: performance.now() - t0 };
    if (performance.now() - t0 > maxMs) return { stats: s, settled: false, ms: performance.now() - t0 };
    await new Promise((r) => setImmediate(r));
  }
}
