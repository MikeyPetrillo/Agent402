// The stock token swap reader (src/stock-swap-reader.js) on a REAL state
// database: its bars are one document row, its ticks run under a lease row.
//
//   * two readers (two lease owners, as two replicas) tick at once: one walks,
//     the other reads nothing (the lease is held);
//   * a restart (a new document handle) resumes from the stored row;
//   * a writer whose row changed under it (the version it read is gone) saves
//     nothing and says so: its chunks are read again next tick, never added twice.
//   STATE_DATABASE_URL=postgres://... node scripts/test-stock-swap-reader-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-stock-swap-reader-pg" });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const guard = setTimeout(() => { console.error("FAIL - the suite did not finish in time"); process.exit(1); }, 120_000);

const sdb = await import("../src/state-db.js");
await sdb.stateDb();
const { createJsonDocument } = await import("../src/json-document.js");
const { createStockSwapReader, SAFE_LAG_BLOCKS } = await import("../src/stock-swap-reader.js");
const { V3_SWAP_TOPIC } = await import("../src/stock-swap-bars.js");

const POOL = "0x" + "c".repeat(40);
const POOLS = [{ pool: POOL, baseIsToken0: true, baseDecimals: 18, quoteDecimals: 6 }];
const NOW_MS = Date.parse("2026-11-28T20:00:00Z");
const NOW_TS = NOW_MS / 1000;
const HEAD = 3_000_000, SPB = 1;
const tsOf = (n) => NOW_TS - (HEAD - n) * SPB;
const w = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, "0");
// One swap every 5,000 blocks at a fixed price (sqrtPriceX96 of 1e-12 x 2^96: 1 USDG per token).
const SQRT = (1n << 96n) / 1_000_000n;
// `until` holds every read of the chain until it settles: two ticks then
// overlap for certain, whatever order the pool's connections open in.
function chain(until = null) {
  const calls = { total: 0 };
  return {
    calls,
    rpc: async (method, params) => { calls.total++; await until; const n = params[0] === "latest" ? HEAD : Number.parseInt(params[0], 16); return { number: "0x" + n.toString(16), timestamp: "0x" + tsOf(n).toString(16) }; },
    logsRead: async (f) => {
      calls.total++;
      await until;
      const from = Number.parseInt(f.fromBlock, 16), to = Number.parseInt(f.toBlock, 16);
      const out = [];
      for (let n = Math.ceil(from / 5000) * 5000; n <= to; n += 5000) out.push({ address: POOL, topics: [V3_SWAP_TOPIC], data: "0x" + w(-(10n ** 18n)) + w(1_000_000n) + w(SQRT) + w(1) + w(0), blockNumber: "0x" + n.toString(16), logIndex: "0x0", blockTimestamp: "0x" + tsOf(n).toString(16) });
      return out;
    },
  };
}
const NAME = "stock-token-swap-bars";
const doc = () => createJsonDocument({ name: NAME, file: null, log: () => {} });
const reader = (c, owner) => createStockSwapReader({ pools: POOLS, rpc: c.rpc, logsRead: c.logsRead, doc: doc(), now: () => NOW_MS, leaseOwner: owner });
const swapsStored = (body) => Object.values(body?.days?.[POOL] || {}).reduce((a, b) => a + b[6], 0);

{
  // Each replica's reads wait until the other's tick has returned (or 10 s),
  // so the walker still holds the lease while the other one asks for it. A
  // pool that opens the second connection late no longer lets the first walk
  // end before the second asks; a lease that let both in would see both walk.
  const ended = () => { let done; const p = new Promise((r) => { done = r; }); return { p, done }; };
  const endA = ended(), endB = ended();
  const within = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 10_000).unref())]);
  const ca = chain(within(endB.p)), cb = chain(within(endA.p));
  const [ra, rb] = await Promise.all([reader(ca, "replica-a").tick().finally(endA.done), reader(cb, "replica-b").tick().finally(endB.done)]);
  const ran = [ra, rb].filter((r) => r.ran);
  ok(ran.length === 1 && [ra, rb].some((r) => r.ran === false && r.reason === "held"), `two replicas tick at once: one walks, the other is held (${ra.ran ? "a" : "b"} walked)`);
  ok((ra.ran ? cb : ca).calls.total === 0, "the held replica makes no read");
  const row = await sdb.documents.get(NAME);
  ok(row && row.body.hi.block > 0 && swapsStored(row.body) > 0, `the walk's bars are one document row (${swapsStored(row.body)} swaps)`);
}

{
  const before = (await sdb.documents.get(NAME)).body;
  const c = chain();
  const r = await reader(c, "replica-b").tick();
  const after = (await sdb.documents.get(NAME)).body;
  ok(r.ran && after.lo.block < before.lo.block && after.hi.block === before.hi.block, "a restarted reader resumes the backfill from the stored row");
  // Every swap in the covered range is counted exactly once.
  const lo = after.lo.block, hi = after.hi.block;
  const expect = Math.floor(hi / 5000) - Math.ceil(lo / 5000) + 1;
  ok(swapsStored(after) === expect, `stored swaps equal the swaps in the covered range (${swapsStored(after)} = ${expect})`);
  ok(after.hi.block <= HEAD - SAFE_LAG_BLOCKS, "the newest covered block stays under the head's safety lag");
}

{
  // A tick whose row changes under it before it saves: the save is refused.
  const c = chain();
  const d = doc();
  const r0 = await d.read();
  const slow = createStockSwapReader({
    pools: POOLS, rpc: c.rpc, now: () => NOW_MS, leaseOwner: "replica-c", doc: d,
    logsRead: async (f) => { const got = await c.logsRead(f); await sdb.documents.put(NAME, { ...r0.body, budget: { day: "2026-11-28", calls: 1 } }); return got; },
  });
  const r = await slow.tick();
  const row = await sdb.documents.get(NAME);
  ok(r.ran && r.result.saved === false && /another writer saved first/.test(r.result.stopped), `the tick saves nothing over a newer row (${r.result.stopped})`);
  ok(row.body.lo.block === r0.body.lo.block && swapsStored(row.body) === swapsStored(r0.body), "the newer row stands, with no chunk added twice");
}

await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${process.env.STATE_DB_SCHEMA} CASCADE`).catch(() => {});
clearTimeout(guard);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
