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

// The caller path: server.js reads the overdue Lightning hashes, looks them up
// in the process's claim store and hands the answer to the alarm.
{
  const { serverSource } = await import("./lib/server-source.js");
  const src = serverSource();
  const at = src.indexOf("refundsOwed: await (async () => {");
  const body = src.slice(at, src.indexOf("refundsOwedWord(", at));
  ok(at > 0 && /const lnOverdue = overdueLightningEvidence\(\);/.test(body)
    && /const awaitingClaim = lnOverdue\.length \? await refundsAwaitingClaim\(\{ store: lightningInvoices\(\), hashes: lnOverdue \}\)\.catch\(\(\) => null\) : null;/.test(body)
    && /refundAlarmStatus\(\{ owedHours, noticeMinutes, awaitingClaim, ownPayer: /.test(body), "server.js reads the claim store for the overdue Lightning debts and passes the answer to refundAlarmStatus");
}

// /terms states the same rule: the window ends the wait, and a claim is taken
// until the refund is paid to the state.
{
  Object.assign(process.env, { MPP_LIGHTNING: "on", LIGHTNING_WALLET_MNEMONIC: "test-fake:terms", LIGHTNING_NETWORK: "regtest", MPP_SECRET_KEY: "terms-test-secret", LIGHTNING_MEMORY_STORE: "on" });
  const { refundClauses } = await import("../src/refund-terms.js");
  const c = refundClauses().find((x) => x.id === "lightning-claim");
  ok(!!c && /you can still claim it from us the same way until we report and pay it to the state/.test(c.text) && /never kept/.test(c.text) && c.claimableUntil === "remitted", `/terms: a Lightning refund past the window can still be claimed from us until remitted (${c ? c.text.slice(-160) : "no clause"})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
