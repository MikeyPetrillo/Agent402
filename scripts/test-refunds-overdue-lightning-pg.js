// The Lightning overdue rule (scripts/test-refunds-overdue-lightning.js) on a
// REAL Postgres: the refund ledger in the state database (read through its
// mirror) and the claim store's table, read in one statement (getMany).
//
//   STATE_DATABASE_URL=postgres://...?sslmode=disable node scripts/test-refunds-overdue-lightning-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { runLightningOverdueScenario } from "./lib/lightning-overdue-scenario.js";
requireTestPg({ label: "test-refunds-overdue-lightning-pg" });
// No volume: the ledger has no file to import or write through.
process.env.REFUND_DB_DIR = join(mkdtempSync(join(tmpdir(), "refunds-overdue-ln-pg-")), "absent");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sdb = await import("../src/state-db.js");
const L = await import("../src/refund-ledger.js");
const R = await import("../src/lightning-refunds.js");
const B = await import("../src/bolt11.js");
const { createLightningInvoiceStore } = await import("../src/lightning-invoices.js");
try {
  ok(L.refundLedgerBackend === "pg", "the ledger is in the state database");
  await L.refundLedgerReady();
  const store = createLightningInvoiceStore({ memory: false });
  await store.ready();
  ok(store.kind === "pg", "the claim store is the state database's table");
  await runLightningOverdueScenario({ L, R, B, store, ok, reset: async () => { await L.__resetRefunds(); } });
  // The batch read is one statement and skips a hash that is not one.
  const rows = await store.getMany(["zz", "0".repeat(64)]);
  ok(Array.isArray(rows) && rows.length === 0, "getMany skips an unreadable hash and answers an empty list for unknown ones");
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
} finally {
  await L.refundLedgerFlush?.().catch(() => {});
  await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
  await sdb.closeStateDb?.().catch(() => {});
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
