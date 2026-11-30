#!/usr/bin/env node
// Unclaimed refunds (src/refund-dormancy.js, the "remit" action in
// src/refund-ledger.js). Pins:
//   - the report lists an owed row only once it is presumed abandoned by the
//     next June 30 cutoff (three years after it was booked), never a younger
//     one, never a paid, void, blocked or synthetic row; owners under the
//     aggregate threshold are totaled in aggregate; no payer in the answer;
//   - "remit" needs a report reference and a note, moves an owed row past the
//     dormancy period only, takes it out of the owed totals and the refund
//     alarm, and the row never moves again (claim, release, paid, void, block,
//     a second remit and a resent debt all leave it);
//   - refund-run never plans a remitted row.
// Offline: file backends in a temp directory.
//
//   node scripts/test-refund-dormancy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.REFUND_DB_DIR = mkdtempSync(join(tmpdir(), "refund-dormancy-"));
const D = await import("../src/refund-dormancy.js");
const L = await import("../src/refund-ledger.js");
const { planRefunds } = await import("./refund-run.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DAY = 86_400_000;

// ---- the cutoff, the window and the threshold ------------------------------------
{
  const c = D.nextReportCutoff(Date.parse("2026-11-30T12:00:00Z"));
  ok(c.cutoff === "2027-06-30" && c.periodStart === "2026-07-01" && c.reportDueBy === "2027-11-01", `after June 30 the next cutoff is next year's (${JSON.stringify(c)})`);
  ok(D.nextReportCutoff(Date.parse("2027-06-30T23:00:00Z")).cutoff === "2027-06-30" && D.nextReportCutoff(Date.parse("2027-07-01T00:00:00Z")).cutoff === "2028-06-30", "June 30 itself is still that year's cutoff");
  ok(D.aggregateThresholdUsd("2026-11-01") === 50 && D.aggregateThresholdUsd("2027-11-01") === 25, "the aggregate threshold is $50, and $25 for a report due from 2026-12-01");
  ok(D.dormancyStart(Date.parse("2029-06-30T00:00:00Z")) === Date.parse("2026-06-30T00:00:00Z"), "dormancy runs three calendar years");
}

// ---- the report ----------------------------------------------------------------
{
  const NOW = Date.parse("2026-11-30T12:00:00Z"); // cutoff 2027-06-30: rows booked by 2024-06-30 23:59:59.999
  const at = (iso) => Date.parse(iso);
  const A = "0xAaAa000000000000000000000000000000000001";
  const rows = [
    { id: 1, status: "owed", payer: A, priceUsd: 10, createdAt: at("2024-06-30T12:00:00Z"), slug: "s", network: "eip155:8453" },
    { id: 2, status: "owed", payer: A.toLowerCase(), priceUsd: 20, createdAt: at("2023-01-01T00:00:00Z") },
    { id: 3, status: "owed", payer: "So1anaOwnerCaseKept", priceUsd: 0.5, createdAt: at("2024-01-01T00:00:00Z") },
    { id: 4, status: "owed", payer: "so1anaownercasekept", priceUsd: 0.25, createdAt: at("2024-01-01T00:00:00Z") },
    { id: 5, status: "owed", payer: A, priceUsd: 99, createdAt: at("2024-07-01T00:00:00Z") },
    { id: 6, status: "paid", payer: A, priceUsd: 99, createdAt: at("2020-01-01T00:00:00Z") },
    { id: 7, status: "blocked", payer: A, priceUsd: 99, createdAt: at("2020-01-01T00:00:00Z") },
    { id: 8, status: "remitted", payer: A, priceUsd: 99, createdAt: at("2020-01-01T00:00:00Z") },
    { id: 9, status: "owed", payer: A, priceUsd: 99, synthetic: 1, createdAt: at("2020-01-01T00:00:00Z") },
  ];
  const r = D.dormancyReport(rows, NOW);
  ok(r.rows.map((x) => x.id).join(",") === "1,2,3,4", `only owed rows presumed abandoned by the cutoff are listed (${r.rows.map((x) => x.id).join(",")})`);
  ok(!r.rows.some((x) => x.id === 5), "a row under three years at the cutoff is not listed");
  ok(r.count === 4 && r.totalUsd === 30.75 && r.syntheticExcluded === 1, `count and total for the report; synthetic rows left out and counted (${r.count} ${r.totalUsd})`);
  ok(r.owners === 3 && r.detailed.owners === 1 && r.detailed.totalUsd === 30 && r.aggregate.owners === 2 && r.aggregate.count === 2 && r.aggregate.totalUsd === 0.75, `one EVM owner in either case, base58 owners kept apart; owners under $25 in aggregate (${JSON.stringify({ a: r.aggregate, d: r.detailed })})`);
  ok(r.rows.find((x) => x.id === 2).late === true && r.rows.find((x) => x.id === 1).late === false && r.late === 1, "a row dormant before the report window is marked late");
  ok(r.rows.find((x) => x.id === 1).dormantOn === "2027-06-30" && r.rows.find((x) => x.id === 1).createdAt === "2024-06-30", "each row names when it was booked and when it is presumed abandoned");
  ok(!/payer|0xaaaa|So1ana/i.test(JSON.stringify(r)), "the report carries no payer");
}

// ---- remit on the ledger ------------------------------------------------------------
{
  L.__resetRefunds();
  const PAYER = "0x00000000000000000000000000000000000000d5";
  const mk = (n) => L.recordRefundOwed({ slug: "web-search", network: "eip155:8453", payer: PAYER, priceUsd: 0.01, tx: `0x${String(n).repeat(64)}`, httpStatus: 502 });
  ok(mk(1) && mk(2) && mk(3), "three owed debts booked");
  const id = (n) => L.listRefunds({ status: "all" }).find((r) => r.evidence === `0x${String(n).repeat(64)}`).id;
  const LATER = Date.now() + 3 * 366 * DAY;
  ok(L.markRefundRemitted(id(1), "", "reported", LATER) === false && L.markRefundRemitted(id(1), "NC-2029-001", "", LATER) === false, "remit needs a report reference and a note");
  ok(L.markRefundRemitted(id(1), "NC-2029-001", "reported", Date.now()) === false, "remit refuses a row under the dormancy period");
  ok(await L.refundRowUpdate({ id: id(1), action: "remit", note: "reported" }) === "invalid", "the operator action without a reference is invalid");
  ok(L.listRefunds({ status: "all" }).find((r) => r.id === id(1)).status === "owed", "and the row is still owed");
  const before = L.refundTotals().owed.n;
  ok(L.markRefundRemitted(id(1), "NC-2029-001", "aggregate line, report filed", LATER) === true, "remit moves an owed row past the dormancy period");
  const row1 = L.listRefunds({ status: "remitted" }).find((r) => r.id === id(1));
  ok(row1 && /report NC-2029-001: aggregate line/.test(row1.note) && row1.paidTx == null, "the row keeps the report reference and the note, with no outbound tx");
  ok(L.refundTotals().owed.n === before - 1 && L.refundTotals().remitted.n === 1, "a remitted row leaves the owed count and is counted remitted");
  ok(L.listRefunds({ status: "owed" }).every((r) => r.id !== id(1)), "the owed list no longer carries it");
  const alarm = L.refundAlarmStatus({ now: LATER, owedHours: 48, noticeMinutes: 15 });
  ok(alarm.owedCount === 2 && alarm.agingCount === 2, `the refund alarm counts only the rows still owed (${alarm.owedCount}/${alarm.agingCount})`);
  ok(L.claimRefundForSend(id(1)) === false && L.releaseStuckSend(id(1), "checked") === false && L.markRefundPaid(id(1), "0x" + "ab".repeat(32)) === false
    && L.markRefundVoid(id(1), "no") === false && L.markRefundBlocked(id(1), "listed") === false && L.markRefundRemitted(id(1), "NC-2", "again", LATER) === false, "a remitted row never moves again");
  ok(mk(1) === false && L.listRefunds({ status: "all" }).find((r) => r.id === id(1)).status === "remitted", "the same debt booked again does not reopen it");
  // A row being sent is never remitted (its chain state needs a person).
  ok(L.claimRefundForSend(id(2)) === true && L.markRefundRemitted(id(2), "NC-3", "reported", LATER) === false, "a sending row is not remitted");
  // refund-run never plans a remitted row.
  const plan = planRefunds(L.listRefunds({ status: "all" }), { senders: { evm: true }, maxEachUsd: 1, maxTotalUsd: 5, maxPerPayerUsd: 5 });
  ok(plan.send.map((r) => r.id).join(",") === String(id(3)) && !Object.values(plan.held).flat().some((r) => r.id === id(1)), `refund-run plans only the owed row, never the remitted one (${plan.send.map((r) => r.id)})`);
  ok(L.owedRowsCreatedBy(Date.now() + DAY).map((r) => r.id).join(",") === String(id(3)), "the report's read takes owed rows only");
  // Only an owed row is remitted: a paid, void, blocked or sending row past
  // the dormancy period is refused and keeps its status.
  ok(mk(4) && mk(5) && mk(6) && mk(7), "four more debts booked");
  ok(L.claimRefundForSend(id(4)) === true && L.markRefundPaid(id(4), "0x" + "ef".repeat(32)) === true, "control: row 4 is paid");
  ok(L.markRefundVoid(id(5), "operator void") === true, "control: row 5 is void");
  ok(L.markRefundBlocked(id(6), "refund-run: payee is on a sanctions list") === true, "control: row 6 is blocked");
  ok(L.claimRefundForSend(id(7)) === true, "control: row 7 is sending");
  for (const [n, status] of [[4, "paid"], [5, "void"], [6, "blocked"], [7, "sending"]]) {
    ok(L.markRefundRemitted(id(n), "NC-2029-009", "reported", LATER) === false, `a ${status} row is refused remit`);
    ok(L.listRefunds({ status: "all" }).find((r) => r.id === id(n)).status === status, `the ${status} row keeps its status`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
