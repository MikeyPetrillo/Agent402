// The paid router call records on a REAL Postgres (src/router-calls.js with
// STATE_DATABASE_URL): each flush is one INSERT of the rows it adds (the
// statement's size does not grow with the rows stored), two stores append
// side by side without losing a row, the read gives the report the same rows
// give directly, and the prune holds the kept days and MAX_ROWS.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-router-calls-pg" });

const sdb = await import("../src/state-db.js");
const { createRouterCallStore, rowOf, routerCallsReport, windowOf, MAX_ROWS, PG_STREAM } = await import("../src/router-calls.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const LINES = `${sdb.stateDbSchema()}.log_lines`;
const count = async () => Number((await sdb.stateQuery(`SELECT count(*)::int AS n FROM ${LINES} WHERE stream = $1`, [PG_STREAM])).rows[0].n);

const NOW = Date.UTC(2026, 10, 30, 12);
try {
  await sdb.stateDb();
  const A = createRouterCallStore({ pg: true, now: () => NOW, pruneEveryMs: 0 });
  const B = createRouterCallStore({ pg: true, now: () => NOW, pruneEveryMs: 0 });
  ok(A.backend === "pg", "the store is on the database");
  // Two containers append side by side.
  for (let i = 0; i < 5; i++) { A.record({ slug: "route-execute", status: 200, run: { kind: "own", ok: true, tool: "hash" } }); B.record({ slug: "route-execute-plus", status: 404, run: { searched: true } }); }
  await Promise.all([A.flush(), B.flush()]);
  ok((await count()) === 10 && A.stats().writes === 1 && A.stats().rowsWritten === 5, `two stores append side by side, one INSERT each (${await count()} rows)`);

  // A full stream: one more call is one row written, whatever is stored.
  const seedRows = [];
  for (let i = 0; i < MAX_ROWS; i++) seedRows.push(rowOf({ at: NOW - (MAX_ROWS - i) * 60_000, slug: "route-execute", status: 200, charged: true, priceUsd: 0.05, rail: "usdc", network: "eip155:8453", payer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", run: { kind: "own", ok: true, tool: "hash" } }));
  for (let i = 0; i < seedRows.length; i += 2000) {
    const part = seedRows.slice(i, i + 2000);
    const params = [PG_STREAM];
    await sdb.stateQuery(`INSERT INTO ${LINES} (stream, body) VALUES ${part.map((r) => { params.push(JSON.stringify(r)); return `($1, $${params.length}::jsonb)`; }).join(", ")}`, params);
  }
  const C = createRouterCallStore({ pg: true, now: () => NOW + 1, pruneEveryMs: 0 });
  const t0 = performance.now();
  C.record({ slug: "route-execute", status: 404, run: { searched: true } });
  await C.flush();
  const ms = performance.now() - t0;
  ok(C.stats().writes === 1 && C.stats().rowsWritten === 1 && ms < 200, `one call on a full stream writes one row (${ms.toFixed(1)} ms)`);

  // The read: the report over it is the report over the same rows.
  const rows = await C.rows();
  const all = (await sdb.stateQuery(`SELECT body FROM ${LINES} WHERE stream = $1`, [PG_STREAM])).rows.map((x) => x.body).sort((a, b) => a.at - b.at);
  const w = windowOf({ days: 30, now: NOW + 2 });
  ok(rows.length === MAX_ROWS && JSON.stringify(routerCallsReport(rows, w)) === JSON.stringify(routerCallsReport(all.slice(all.length - MAX_ROWS), w)), `the report read from the stream is the report over the newest MAX_ROWS rows (${rows.length})`);

  // Retention: MAX_ROWS, then the kept days.
  const pruned = await C.prune();
  ok(pruned === 11 && (await count()) === MAX_ROWS, `the prune keeps MAX_ROWS rows (${pruned} pruned, ${await count()} kept)`);
  const later = createRouterCallStore({ pg: true, now: () => NOW + 200 * 86_400_000, pruneEveryMs: 0 });
  ok((await later.prune()) === MAX_ROWS && (await count()) === 0 && (await later.rows()).length === 0, "rows past the kept days are pruned from the stream");
  for (const s of [A, B, C, later]) s.stop();
} finally {
  await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
  await sdb.closeStateDb?.().catch?.(() => {});
}
console.log(`test-router-calls-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
