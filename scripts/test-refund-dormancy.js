#!/usr/bin/env node
// Unclaimed refunds (src/refund-dormancy.js, the "remit" action in
// src/refund-ledger.js). Pins:
//   - the report lists an owed row only once it is presumed abandoned by the
//     next June 30 cutoff (three years after it was booked), never a younger
//     one, never a paid, void or synthetic row; a sanctions-blocked row is
//     listed labeled as blocked property never remitted to the state (OFAC
//     rules govern it) and left out of the state report's totals; owners under
//     the aggregate threshold are totaled in aggregate; no payer in the answer;
//   - "remit" needs a report reference and a note, moves an owed row past the
//     dormancy period only, takes it out of the owed totals and the refund
//     alarm, and the row never moves again (claim, release, paid, void, block,
//     a second remit and a resent debt all leave it);
//   - refund-run never plans a remitted row;
//   - from July 1 a row the last cutoff's report lists is held by refund-run
//     (no switch releases it) until remitted, so the owner is never paid
//     twice; a younger row is planned as before;
//   - the unclaimedReport word reads ok, due from July 1 while a listed row or
//     credit balance waits, overdue once the November 1 due date of the
//     earliest report that listed one has passed (a missed report stays
//     overdue), and ok again once every one is remitted; the status Worker
//     and the heartbeat page on due and overdue;
//   - a dormant credit balance is remitted only by the operator's credits
//     remit (reference and note, a listed balance only): the balance goes to
//     zero with the reference kept, and the key can no longer spend it;
//   - during the filing season the report covers the cutoff just passed;
//   - unspent prepaid credit balances with no activity for three years by the
//     cutoff are a separate block of counts and totals with each listed key's
//     id (never the key or an email), and the report changes no balance.
// Offline: file backends in a temp directory.
//
//   node scripts/test-refund-dormancy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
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
  ok(r.rows.map((x) => x.id).join(",") === "1,2,3,4,7", `only owed and held rows presumed abandoned by the cutoff are listed (${r.rows.map((x) => x.id).join(",")})`);
  const b7 = r.rows.find((x) => x.id === 7);
  ok(b7?.hold === "sanctions-blocked" && b7.remitToState === false && b7.governedBy === "OFAC" && /not reported or remitted to the state/.test(b7.note) && !("held" in b7), `a sanctions-blocked row is labeled blocked property, never remitted to the state (${JSON.stringify(b7)})`);
  ok(r.rows.filter((x) => x.hold).length === 1 && r.rows.filter((x) => x.remitToState === false).length === 1, "only the blocked row carries the label");
  ok(r.sanctionsBlocked.count === 1 && r.sanctionsBlocked.totalUsd === 99, `blocked property is counted apart (${JSON.stringify(r.sanctionsBlocked)})`);
  ok(!r.rows.some((x) => x.id === 5), "a row under three years at the cutoff is not listed");
  ok(r.count === 4 && r.totalUsd === 30.75 && r.syntheticExcluded === 1, `count and total for the report; synthetic rows left out and counted (${r.count} ${r.totalUsd})`);
  ok(r.owners === 3 && r.detailed.owners === 1 && r.detailed.totalUsd === 30 && r.aggregate.owners === 2 && r.aggregate.count === 2 && r.aggregate.totalUsd === 0.75, `one EVM owner in either case, base58 owners kept apart; owners under $25 in aggregate (${JSON.stringify({ a: r.aggregate, d: r.detailed })})`);
  ok(r.rows.find((x) => x.id === 2).late === true && r.rows.find((x) => x.id === 1).late === false && r.late === 1, "a row dormant before the report window is marked late (the blocked row is not in the state report)");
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
  { // a very large set of listed rows still yields a word (a spread into Math.min throws past ~125k arguments)
    const many = Array.from({ length: 200000 }, () => LISTED);
    let w; try { w = D.unclaimedReportWord(many, AUG); } catch (e) { w = `threw ${e.name}`; }
    ok(w === "due", `200,000 listed rows still read due (${w})`);
  }
  ok(D.unclaimedReportWord([{ ...LISTED, status: "remitted" }, YOUNG], AUG) === "ok" && D.unclaimedReportWord([SYN], AUG) === "ok", "ok again once the listed row is remitted; our synthetic rows never page");
  ok(D.unclaimedReportWord([LISTED], at("2028-07-02T00:00:00Z")) === "overdue", "a row left unremitted past its report's due date stays overdue the next July, never due again");
  // The oldest listing decides: a row booked 2023-06-30 was first listed by the
  // 2026-06-30 report (due 2026-11-01), so it is overdue in July 2027 even
  // though the 2027 report is not yet due; a row first listed by 2027's is due.
  const OLD = { ...LISTED, id: 14, evidence: "0x" + "14".repeat(32), createdAt: at("2023-06-30T00:00:00Z") };
  const JUL2 = at("2027-07-02T00:00:00Z");
  ok(D.listingOf(OLD.createdAt).cut.cutoff === "2026-06-30" && D.unclaimedReportWord([OLD], JUL2) === "overdue" && D.unclaimedReportWord([OLD, LISTED], JUL2) === "overdue", "a 2023-06-30 row read on 2027-07-02 reads overdue (its 2026 report was missed)");
  ok(D.unclaimedReportWord([LISTED], JUL2) === "due", "CONTROL: a row first listed by the 2027 report reads due on 2027-07-02");
  // A row held for review (blocked) three years is listed and never paid by
  // refund-run, but is never remitted here, so it does not hold the word.
  const HELD = { ...LISTED, id: 15, evidence: "0x" + "15".repeat(32), status: "blocked" };
  ok(D.listedForReport(HELD, AUG) && D.unclaimedReportWord([HELD], AUG) === "ok", "a held row is listed for the report but does not hold the word (it is never remitted here)");
  const pHeld = planRefunds([HELD, YOUNG], { ...opts, now: AUG });
  ok(pHeld.send.map((r) => r.id).join() === "12" && !pHeld.send.some((r) => r.id === 15), "refund-run never pays the held row");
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
  ok(!/@example|emailKey|"email"/.test(JSON.stringify(r)) && c.listed.map((x) => x.keyId).join() === "ck_1,ck_2" && c.listed.every((x) => Object.keys(x).join() === "keyId,balanceUsd,lastActivity,aggregate"), `the credits block lists each key id and balance for the remit, and no email (${JSON.stringify(c.listed)})`);
  ok(JSON.stringify(recs) === before, "the report changes no balance");
  ok(!("credits" in D.dormancyReport([], NOW)), "without the credits store the report has no credits block");
  // A promotion code: only the paid share of a balance is owed (and reported);
  // credits loaded free have no cash value.
  const old = recs[0];
  const half = { ...old, keyId: "ck_h", emailKey: "h@example.com", balanceMicro: 20_000_000, payments: [{ at: Date.parse(old.createdAt), cents: 1000, creditCents: 2000 }] };
  const free = { ...old, keyId: "ck_f", emailKey: "g@example.com", balanceMicro: 20_000_000, payments: [{ at: Date.parse(old.createdAt), cents: 0, creditCents: 2000 }] };
  const promo = D.dormancyReport([], NOW, { credits: [half, free] }).credits;
  ok(promo.keys === 1 && promo.totalUsd === 10 && promo.listed.map((x) => `${x.keyId}:${x.balanceUsd}`).join() === "ck_h:10", `a key bought at half price is reported at the amount paid for its balance, and a free one not at all (${JSON.stringify(promo.listed)})`);
  ok(!D.creditDormantBy(free, Date.parse("2030-01-01T00:00:00Z")) && D.creditDormantBy(half, Date.parse("2030-01-01T00:00:00Z")), "a balance loaded free is never presumed abandoned property; a paid one is");
  ok(D.dormancyReport([], NOW, { credits: [old] }).credits.totalUsd === old.balanceMicro / 1e6, "CONTROL: a key with no promotion code is reported at its whole balance");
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
  ok(/unclaimedReport: await unclaimedReportWordShared\(async \(\) => \{[\s\S]{0,300}_credits\.balanceRecordsShared\(\)\.catch\(\(\) => null\)[\s\S]{0,200}return \{ rows: owedRowsCreatedBy\(lastReportCutoff\(now\)\.listedBy\), credits, now \};\s*\}\)\.then\(\(status\) => \(\{ status \}\), \(\) => \(\{ status: "unknown" \}\)\)/.test(src), "/api/gateway-status publishes unclaimedReport, shared for its window, from the owed rows and the credit balances the last cutoff lists");
  ok(/app\.post\("\/__operator\/credits\/remit", express\.json\(\), async \(req, res\) => \{\s*if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(src), "the credits remit is an operator route, refused without the token");
}

// ---- a dormant credit balance: the word, then the operator's remit -------------------
{
  const { createCredits, hashKey } = await import("../src/credits.js");
  const dir = mkdtempSync(join(tmpdir(), "refund-dormancy-remit-"));
  const { writeFileSync } = await import("node:fs");
  const at = (iso) => Date.parse(iso);
  let clock = at("2027-08-15T12:00:00Z");
  // Key records written as the store keeps them, under the hash of a real key:
  // A dormant since 2024, B used last year, C dormant too (for the early try).
  const KEY_A = "a402_" + "A".repeat(40), KEY_B = "a402_" + "B".repeat(40), KEY_C = "a402_" + "C".repeat(40);
  const put = (key, rec) => writeFileSync(join(dir, `k_${hashKey(key)}.json`), JSON.stringify({ heldMicro: 0, loadedMicro: 5_000_000, spentMicro: 1_000_000, calls: 3, createdAt: "2024-01-10T00:00:00.000Z", ...rec }));
  put(KEY_A, { keyId: "aaaaaaaaaaa1", balanceMicro: 4_000_000, lastUsedAt: "2024-03-01T00:00:00.000Z", email: "a@example.com", emailKey: "a@example.com" });
  put(KEY_B, { keyId: "bbbbbbbbbbb2", balanceMicro: 4_000_000, lastUsedAt: "2026-03-01T00:00:00.000Z", email: "b@example.com", emailKey: "b@example.com" });
  put(KEY_C, { keyId: "ccccccccccc3", balanceMicro: 4_000_000, lastUsedAt: "2024-03-01T00:00:00.000Z", email: "c@example.com", emailKey: "c@example.com" });
  const cr = createCredits({ stripe: null, baseUrl: "http://x", storeDir: dir, now: () => clock });
  const only = async (id) => (await cr.balanceRecords()).filter((r) => r.keyId === id);
  ok(D.unclaimedReportWord([], clock, { credits: await only("aaaaaaaaaaa1") }) === "due" && D.unclaimedReportWord([], clock, { credits: await only("bbbbbbbbbbb2") }) === "ok", "a dormant credit balance alone reads due from July 1; one used since does not");
  ok(D.unclaimedReportWord([], at("2027-11-02T00:00:00Z"), { credits: await only("aaaaaaaaaaa1") }) === "overdue" && D.unclaimedReportWord([], clock, { credits: null }) === "unknown", "overdue after its report's November 1; unknown when the credits read failed");
  ok((await cr.remitDormant("aaaaaaaaaaa1", { reference: "", note: "filed" })).status === "invalid" && (await cr.remitDormant("aaaaaaaaaaa1", { reference: "NC-2027-7", note: " " })).status === "invalid", "the credits remit needs a report reference and a note");
  ok((await cr.remitDormant("bbbbbbbbbbb2", { reference: "NC-2027-7", note: "filed" })).status === "not_listed", "a balance used within three years of the cutoff is refused");
  ok((await cr.remitDormant("ddddddddddd4", { reference: "NC-2027-7", note: "filed" })).status === "not_found", "an unknown key id is not found");
  clock = at("2027-06-15T12:00:00Z");
  ok((await cr.remitDormant("ccccccccccc3", { reference: "NC-2027-9", note: "early" })).status === "not_listed", "before the cutoff's July 1 a balance is not yet listed, so it cannot be remitted");
  clock = at("2027-08-15T12:00:00Z");
  const KEY_D = "a402_" + "D".repeat(40);
  put(KEY_D, { keyId: "ddddddddddd5", balanceMicro: 4_000_000, heldMicro: 10_000, lastUsedAt: "2024-03-01T00:00:00.000Z", email: "d@example.com", emailKey: "d@example.com" });
  const cr2 = createCredits({ stripe: null, baseUrl: "http://x", storeDir: dir, now: () => clock });
  ok((await cr2.remitDormant("ddddddddddd5", { reference: "NC-2027-7", note: "filed" })).status === "not_listed", "a key with a call in flight is not remitted");
  const spend = async (store, key) => store.authorize(key, 0.01);
  ok((await spend(cr2, KEY_A))?.ok === true, "CONTROL: before the remit the dormant key still spends");
  for (const r of await cr2.balanceRecords()) if (r.keyId === "aaaaaaaaaaa1" && r.heldMicro) await cr2.release(hashKey(KEY_A), r.heldMicro);
  ok((await only("aaaaaaaaaaa1"))[0].balanceMicro === 4_000_000 && !(await only("aaaaaaaaaaa1"))[0].heldMicro, "nothing moved before the remit");
  const done = await cr2.remitDormant("aaaaaaaaaaa1", { reference: "NC-2027-7", note: "aggregate line, report filed" });
  const [after] = await only("aaaaaaaaaaa1");
  ok(done.status === "remitted" && done.amountUsd === 4 && after.balanceMicro === 0 && after.remitted?.[0]?.reference === "NC-2027-7" && after.remitted[0].micro === 4_000_000 && after.remitted[0].note === "aggregate line, report filed" && after.history?.at(-1)?.k === "remitted", `the remit zeroes the balance with the reference, the note and the amount kept (${JSON.stringify(done)})`);
  const refused = await spend(cr2, KEY_A);
  ok(refused?.ok === false && refused.reason === "insufficient", `the key can no longer spend the remitted amount (${JSON.stringify(refused)})`);
  ok(D.unclaimedReportWord([], clock, { credits: await only("aaaaaaaaaaa1") }) === "ok", "the word reads ok once the balance is remitted");
  ok((await cr2.remitDormant("aaaaaaaaaaa1", { reference: "NC-2027-8", note: "again" })).status === "not_listed", "a remitted balance is never remitted twice");
  ok(!D.dormancyReport([], clock, { credits: await cr2.balanceRecords() }).credits.listed.some((x) => x.keyId === "aaaaaaaaaaa1"), "the report no longer lists it");
  // The shared read behind the public word is one walk per window.
  const cr3 = createCredits({ stripe: null, baseUrl: "http://x", storeDir: dir, now: () => clock });
  ok(typeof cr3.balanceRecordsShared === "function" && (await cr3.balanceRecordsShared()) === (await cr3.balanceRecordsShared()), "the public word's read is shared inside its window");
  // A key bought with a promotion code remits only the paid share; a key
  // loaded free is never listed, so never remitted.
  const KEY_H = "a402_" + "H".repeat(40), KEY_F = "a402_" + "F".repeat(40);
  put(KEY_H, { keyId: "hhhhhhhhhhh6", balanceMicro: 20_000_000, lastUsedAt: "2024-03-01T00:00:00.000Z", email: "h@example.com", emailKey: "h@example.com", payments: [{ at: at("2024-01-10T00:00:00Z"), cents: 1000, creditCents: 2000 }] });
  put(KEY_F, { keyId: "fffffffffff7", balanceMicro: 20_000_000, lastUsedAt: "2024-03-01T00:00:00.000Z", email: "f@example.com", emailKey: "f@example.com", payments: [{ at: at("2024-01-10T00:00:00Z"), cents: 0, creditCents: 2000 }] });
  const cr4 = createCredits({ stripe: null, baseUrl: "http://x", storeDir: dir, now: () => clock });
  const h = await cr4.remitDormant("hhhhhhhhhhh6", { reference: "NC-2027-7", note: "filed" });
  const [hAfter] = (await cr4.balanceRecords()).filter((r) => r.keyId === "hhhhhhhhhhh6");
  ok(h.status === "remitted" && h.amountUsd === 10 && hAfter.balanceMicro === 0 && hAfter.remitted?.[0]?.micro === 10_000_000 && hAfter.remitted[0].creditMicro === 20_000_000, `a half-price key remits the amount paid for its balance, never the credits' face value (${JSON.stringify(h)})`);
  ok((await cr4.remitDormant("fffffffffff7", { reference: "NC-2027-7", note: "filed" })).status === "not_listed", "a key loaded free under a code is never listed, so never remitted");
}

// ---- the public word is computed once per window, and afresh after a remit ----------
// /api/gateway-status is public and uncached: a request loop must not walk
// every owed row and every credits key record once per read.
{
  const at = (iso) => Date.parse(iso);
  const AUG = at("2027-08-15T12:00:00Z");
  const dormant = { keyId: "k", balanceMicro: 1_000_000, createdAt: "2024-01-01T00:00:00.000Z" };
  const fresh = { keyId: "f", balanceMicro: 1_000_000, createdAt: "2027-01-01T00:00:00.000Z" };
  const credits = Array.from({ length: 50_000 }, (_, i) => (i === 49_999 ? dormant : fresh));
  let reads = 0;
  const read = () => { reads++; return { rows: [], credits, now: AUG }; };
  D.forgetUnclaimedReportWord();
  const t0 = performance.now();
  const one = await D.unclaimedReportWordShared(read, { now: AUG });
  const firstMs = performance.now() - t0;
  const times = [];
  const words = new Set([one]);
  for (let i = 1; i < 100; i++) {
    const t = performance.now();
    words.add(await D.unclaimedReportWordShared(read, { now: AUG + i * 100 }));
    times.push(performance.now() - t);
  }
  const slowest = maxOf(times);
  ok(reads === 1 && words.size === 1 && one === "due", `100 reads of the word over 50,000 key records inside its window compute it once (${reads} computations, word ${one}, first ${firstMs.toFixed(1)} ms)`);
  ok(slowest < 5, `each shared read is fast (slowest ${slowest.toFixed(2)} ms)`);
  // Concurrent readers share one computation.
  D.forgetUnclaimedReportWord(); reads = 0;
  await Promise.all(Array.from({ length: 20 }, () => D.unclaimedReportWordShared(read, { now: AUG })));
  ok(reads === 1, `20 concurrent reads share one computation (${reads})`);
  ok((await D.unclaimedReportWordShared(read, { now: AUG + D.UNCLAIMED_WORD_TTL_MS })) === "due" && reads === 2, "CONTROL: past the window the word is computed again");
  // unknown (a failed read) and a thrown read are not kept.
  D.forgetUnclaimedReportWord();
  let failing = true; reads = 0;
  const flaky = () => { reads++; return failing ? { rows: null, credits, now: AUG } : { rows: [], credits: [], now: AUG }; };
  ok((await D.unclaimedReportWordShared(flaky, { now: AUG })) === "unknown", "a failed read reads unknown");
  failing = false;
  ok((await D.unclaimedReportWordShared(flaky, { now: AUG + 1 })) === "ok" && reads === 2, "and is not kept: the next read inside the window computes again");
  D.forgetUnclaimedReportWord();
  let threw = 0;
  const boom = () => { threw++; throw new Error("read failed"); };
  let caught = false; try { await D.unclaimedReportWordShared(boom, { now: AUG }); } catch { caught = true; }
  ok(caught && (await D.unclaimedReportWordShared(() => ({ rows: [], credits: [], now: AUG }), { now: AUG + 1 })) === "ok" && threw === 1, "a read that throws is not kept either");
  D.forgetUnclaimedReportWord();
}

// ---- a remit forgets the public word ----------------------------------------------
{
  const { createCredits, hashKey } = await import("../src/credits.js");
  const { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "refund-dormancy-word-"));
  const at = (iso) => Date.parse(iso);
  const clock = at("2027-08-15T12:00:00Z");
  const KEY = "a402_" + "W".repeat(40);
  writeFileSync(join(dir, `k_${hashKey(KEY)}.json`), JSON.stringify({ keyId: "wwwwwwwwwww1", balanceMicro: 2_000_000, heldMicro: 0, loadedMicro: 2_000_000, spentMicro: 0, calls: 0, createdAt: "2024-01-10T00:00:00.000Z", lastUsedAt: "2024-03-01T00:00:00.000Z", email: "w@example.com", emailKey: "w@example.com" }));
  const cr = createCredits({ stripe: null, baseUrl: "http://x", storeDir: dir, now: () => clock });
  const read = async () => ({ rows: [], credits: await cr.balanceRecordsShared(), now: clock });
  D.forgetUnclaimedReportWord();
  ok((await D.unclaimedReportWordShared(read, { now: clock })) === "due", "the shared word reads due while the dormant balance waits");
  ok((await D.unclaimedReportWordShared(read, { now: clock + 1000 })) === "due", "CONTROL: inside the window the kept word is answered");
  ok((await cr.remitDormant("wwwwwwwwwww1", { reference: "NC-2027-7", note: "filed" })).status === "remitted", "the credits remit lands");
  ok((await D.unclaimedReportWordShared(read, { now: clock + 2000 })) === "ok", "after the credits remit the word is computed afresh inside the window (ok)");
  // The ledger's remit forgets it too: a read that sees the owed rows the
  // word keeps, a refused remit keeps the memo, a landed one forgets it.
  L.__resetRefunds();
  ok(L.recordRefundOwed({ slug: "web-search", network: "eip155:8453", payer: "0x00000000000000000000000000000000000000d7", priceUsd: 0.01, tx: `0x${"7".repeat(64)}`, httpStatus: 502 }), "an owed debt is booked");
  const rowId = L.listRefunds({ status: "all" }).find((r) => r.evidence === `0x${"7".repeat(64)}`).id;
  const LATER = Date.now() + 3 * 366 * DAY;
  let ledgerReads = 0;
  const ledgerRead = () => { ledgerReads++; return { rows: L.owedRowsCreatedBy(LATER), credits: [], now: LATER }; };
  D.forgetUnclaimedReportWord();
  const w1 = await D.unclaimedReportWordShared(ledgerRead, { now: clock });
  ok(w1 !== "unknown" && (await D.unclaimedReportWordShared(ledgerRead, { now: clock + 1 })) === w1 && ledgerReads === 1, `the ledger word is kept inside its window (${w1}, ${ledgerReads} reads)`);
  ok(L.markRefundRemitted(rowId, "", "reported", LATER) === false && (await D.unclaimedReportWordShared(ledgerRead, { now: clock + 2 })) === w1 && ledgerReads === 1, "a refused remit keeps the memo");
  ok(L.markRefundRemitted(rowId, "NC-2029-077", "reported", LATER) === true, "the ledger remit lands");
  await D.unclaimedReportWordShared(ledgerRead, { now: clock + 3 });
  ok(ledgerReads === 2, `after the ledger remit the word is computed afresh inside the window (${ledgerReads} reads)`);
  L.__resetRefunds();
  D.forgetUnclaimedReportWord();
}

// ---- a failed ledger read is unknown, never ok// ---- a failed ledger read is unknown, never ok ------------------------------------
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
