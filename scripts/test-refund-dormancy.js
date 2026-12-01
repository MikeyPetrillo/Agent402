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
//   - refund-run never plans a remitted row;
//   - from July 1 a row the last cutoff's report lists is held by refund-run
//     (no switch releases it) until remitted, so the owner is never paid
//     twice; a younger row is planned as before;
//   - the unclaimedReport word reads ok, due from July 1 while a listed row is
//     owed, overdue from November 1, and ok again once every one is remitted;
//     the status Worker and the heartbeat page on due and overdue;
//   - during the filing season the report covers the cutoff just passed;
//   - unspent prepaid credit balances with no activity for three years by the
//     cutoff are a separate block of counts and totals, no key or email, and
//     no balance changes.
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

// ---- the filing season: report, refund-run hold and the status word ----------------
{
  const at = (iso) => Date.parse(iso);
  const A = "0xAaAa000000000000000000000000000000000001";
  const LISTED = { id: 11, status: "owed", payer: A, priceUsd: 0.2, network: "eip155:8453", evidence: "0x" + "11".repeat(32), createdAt: at("2024-05-01T00:00:00Z") };
  const YOUNG = { id: 12, status: "owed", payer: A, priceUsd: 0.3, network: "eip155:8453", evidence: "0x" + "12".repeat(32), createdAt: at("2024-08-01T00:00:00Z") };
  const SYN = { ...LISTED, id: 13, evidence: "0x" + "13".repeat(32), synthetic: 1 };
  const JUNE = at("2027-06-15T12:00:00Z"), AUG = at("2027-08-15T12:00:00Z"), OCT31 = at("2027-10-31T23:59:59Z"), NOV1 = at("2027-11-01T00:00:00Z");
  ok(D.reportCutoff(AUG).cutoff === "2027-06-30" && D.reportCutoff(OCT31).cutoff === "2027-06-30" && D.reportCutoff(NOV1).cutoff === "2028-06-30" && D.reportCutoff(JUNE).cutoff === "2027-06-30", "from July 1 to October 31 the report covers the cutoff just passed, then the next");
  const rAug = D.dormancyReport([LISTED, YOUNG], AUG);
  ok(rAug.cutoff === "2027-06-30" && rAug.rows.map((x) => x.id).join() === "11" && rAug.late === 0, `in August the report lists the row dormant by June 30, not marked late, and not the younger one (${rAug.rows.map((x) => x.id)} late ${rAug.late})`);
  ok(D.listedForReport(LISTED, AUG) && !D.listedForReport(LISTED, JUNE) && !D.listedForReport(YOUNG, AUG) && !D.listedForReport(SYN, AUG) && !D.listedForReport({ ...LISTED, status: "remitted" }, AUG), "a row is listed from July 1 after its cutoff; not before, not a younger, synthetic or remitted row");
  const opts = { senders: { evm: true }, maxEachUsd: 1, maxTotalUsd: 5, maxPerPayerUsd: 5, includeReviewHolds: true, includeRepeatHangups: true, includeLastingHangups: true, includeSynthetic: true };
  const { UNCLAIMED_REPORT_HOLD } = await import("./refund-run.js");
  const pAug = planRefunds([LISTED, YOUNG, SYN], { ...opts, now: AUG });
  ok(pAug.send.map((r) => r.id).join() === "12,13" && (pAug.held[UNCLAIMED_REPORT_HOLD] || []).map((r) => r.id).join() === "11", `refund-run holds the listed row whatever switch the run sets, and plans the younger and our own synthetic one (${pAug.send.map((r) => r.id)})`);
  const pDec = planRefunds([LISTED], { ...opts, now: at("2027-12-15T00:00:00Z") });
  ok(pDec.send.length === 0 && (pDec.held[UNCLAIMED_REPORT_HOLD] || []).length === 1, "and still holds it after November 1, until it is remitted");
  ok(planRefunds([LISTED], { ...opts, now: JUNE }).send.map((r) => r.id).join() === "11", "CONTROL: before the cutoff's July 1 the same row is planned");
  ok(D.unclaimedReportWord([], AUG) === "ok" && D.unclaimedReportWord([YOUNG], AUG) === "ok" && D.unclaimedReportWord([LISTED], JUNE) === "ok", "the word reads ok with nothing listed");
  ok(D.unclaimedReportWord([LISTED, YOUNG], AUG) === "due" && D.unclaimedReportWord([LISTED], OCT31) === "due", "due from July 1 while a listed row is owed");
  ok(D.unclaimedReportWord([LISTED], NOV1) === "overdue" && D.unclaimedReportWord([LISTED], at("2028-06-01T00:00:00Z")) === "overdue", "overdue once November 1 has passed");
  ok(D.unclaimedReportWord([{ ...LISTED, status: "remitted" }, YOUNG], AUG) === "ok" && D.unclaimedReportWord([SYN], AUG) === "ok", "ok again once the listed row is remitted; our synthetic rows never page");
  ok(D.unclaimedReportWord([LISTED], at("2028-07-02T00:00:00Z")) === "due", "a row left unremitted is listed again, late, for the next report and reads due again");
}

// ---- unspent prepaid credits in the report -------------------------------------
{
  const at = (iso) => Date.parse(iso);
  const NOW = at("2027-08-15T12:00:00Z"); // cutoff 2027-06-30: no activity after 2024-06-30
  const rec = (o) => ({ keyId: "ck_x", email: "a@example.com", emailKey: "a@example.com", createdAt: "2024-01-01T00:00:00.000Z", lastUsedAt: null, ...o });
  const recs = [
    rec({ keyId: "ck_1", balanceMicro: 30_000_000 }),                                                     // $30, dormant: detailed
    rec({ keyId: "ck_2", balanceMicro: 2_000_000, emailKey: "b@example.com", email: "b@example.com" }),    // $2, dormant: aggregate
    rec({ keyId: "ck_3", balanceMicro: 5_000_000, emailKey: "c@example.com", lastUsedAt: "2025-01-01T00:00:00.000Z" }), // used since
    rec({ keyId: "ck_4", balanceMicro: 5_000_000, emailKey: "d@example.com", payments: [{ at: at("2025-03-01T00:00:00Z"), kind: "topup" }] }), // topped up since
    rec({ keyId: "ck_5", balanceMicro: 0, emailKey: "e@example.com" }),                                   // nothing left
    rec({ keyId: "ck_6", balanceMicro: 9_000_000, emailKey: "f@example.com", disabled: true, disabledReason: "refunded" }), // returned by card refund
  ];
  const before = JSON.stringify(recs);
  const r = D.dormancyReport([], NOW, { credits: recs });
  const c = r.credits;
  ok(c && c.keys === 2 && c.owners === 2 && c.totalUsd === 32 && c.detailed.owners === 1 && c.detailed.totalUsd === 30 && c.aggregate.owners === 1 && c.aggregate.totalUsd === 2 && c.lastActivityBy === "2024-06-30" && c.returnedExcluded === 1, `dormant balances are counted and totaled apart from refunds, owners under $25 in aggregate (${JSON.stringify(c)})`);
  ok(!/ck_|@example|emailKey|keyId/.test(JSON.stringify(r)), "the credits block carries no key, key id or email");
  ok(JSON.stringify(recs) === before, "the report changes no balance");
  ok(!("credits" in D.dormancyReport([], NOW)), "without the credits store the report has no credits block");
  ok(D.creditActivityAt(rec({ lastUsedAt: "2026-01-01T00:00:00.000Z", payments: [{ at: at("2025-01-01T00:00:00Z") }] })) === at("2026-01-01T00:00:00Z"), "a key's last activity is its latest purchase, top-up or charge");
}

// ---- the store and the route read the same records --------------------------------
{
  const { createCredits } = await import("../src/credits.js");
  const dir = mkdtempSync(join(tmpdir(), "refund-dormancy-credits-"));
  const cr = createCredits({ stripe: null, baseUrl: "http://x", storeDir: dir });
  ok(typeof cr.balanceRecords === "function" && Array.isArray(await cr.balanceRecords()), "the credits store answers its records for the report");
  const { serverSource } = await import("./lib/server-source.js");
  const src = serverSource();
  ok(/creditsStore: \(\) => _credits/.test(src) && /const rows = owedRowsCreatedBy\(dormancyStart\(reportCutoff\(now\)\.cutoffMs\)\);\s*if \(!rows\) return res\.status\(503\)[\s\S]{0,200}dormancyReport\(rows, now, \{ credits \}\)/.test(src), "the operator report reads the credits store and the filing-season cutoff, and answers 503 when the ledger cannot be read");
  ok(/unclaimedReport: \(\(\) => \{[\s\S]{0,300}unclaimedReportWord\(owedRowsCreatedBy\(lastReportCutoff\(now\)\.listedBy\), now\)/.test(src), "/api/gateway-status publishes unclaimedReport from the owed rows the last cutoff lists");
}

// ---- a failed ledger read is unknown, never ok ------------------------------------
// The word pages on due and overdue and closes on ok, so a read that failed
// must not read as "nothing owed". File mode: the query itself fails (the
// table is renamed under the ledger by a second connection). Database mode:
// before the first pull from Postgres has finished.
{
  const AUG = Date.parse("2027-08-15T12:00:00Z");
  ok(D.unclaimedReportWord(null, AUG) === "unknown" && D.unclaimedReportWord(undefined, AUG) === "unknown", "the word reads unknown when there are no rows to read, not ok");
  const { default: Database } = await import("better-sqlite3");
  const side = new Database(join(process.env.REFUND_DB_DIR, "agent402-refunds.db"));
  side.exec("ALTER TABLE refunds RENAME TO refunds_away");
  try {
    const rows = L.owedRowsCreatedBy(Date.now());
    ok(rows === null, `a failed ledger query answers null, not an empty list (${JSON.stringify(rows)?.slice(0, 40)})`);
    ok(D.unclaimedReportWord(L.owedRowsCreatedBy(Date.now()), AUG) === "unknown", "so the gateway-status word reads unknown on a failed read");
  } finally { side.exec("ALTER TABLE refunds_away RENAME TO refunds"); side.close(); }
  ok(Array.isArray(L.owedRowsCreatedBy(Date.now())), "control: the same read answers a list once the table is back");
  const { execFileSync } = await import("node:child_process");
  const probe = `const L = await import(${JSON.stringify(new URL("../src/refund-ledger.js", import.meta.url).href)}); const D = await import(${JSON.stringify(new URL("../src/refund-dormancy.js", import.meta.url).href)}); const r = L.owedRowsCreatedBy(Date.now()); console.log(JSON.stringify({ rows: r, word: D.unclaimedReportWord(r) })); process.exit(0);`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], { env: { ...process.env, STATE_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none?sslmode=disable", REFUND_DB_DIR: mkdtempSync(join(tmpdir(), "refund-dormancy-pg-")) }, encoding: "utf8", timeout: 30_000 });
  const { childJson } = await import("./lib/child-json.js");
  const got = childJson(out);
  ok(got.rows === null && got.word === "unknown", `database mode before the first pull: the read is null and the word unknown (${JSON.stringify(got)})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
