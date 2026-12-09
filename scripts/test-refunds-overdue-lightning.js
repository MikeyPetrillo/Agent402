// refundsOwed reads overdue once a buyer's refund has been owed past
// OWED_REFUND_OVERDUE_DAYS (src/refunds-owed-word.js). A Lightning refund is
// repaid only once its buyer claims it with an invoice (src/lightning-refunds.js),
// so one still waiting on that claim is not our delay: the alarm reads the
// claim store and leaves it out of the overdue count; it stays owed and aging.
// This suite runs the scenario on the SQLite ledger and the in-memory claim
// store; scripts/test-refunds-overdue-lightning-pg.js runs it on Postgres.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLightningOverdueScenario } from "./lib/lightning-overdue-scenario.js";

process.env.REFUND_DB_DIR = mkdtempSync(join(tmpdir(), "refunds-overdue-ln-"));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const L = await import("../src/refund-ledger.js");
const R = await import("../src/lightning-refunds.js");
const B = await import("../src/bolt11.js");
const { createLightningInvoiceStore } = await import("../src/lightning-invoices.js");
ok(L.refundLedgerBackend === "file", "the ledger is the SQLite file");
const store = createLightningInvoiceStore({ memory: true });
await runLightningOverdueScenario({ L, R, B, store, ok, reset: async () => { await L.__resetRefunds(); } });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
