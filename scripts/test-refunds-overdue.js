// An owed refund is reviewed within 7 days (src/settle-first-copy.js
// OWED_REFUND_REVIEW_DAYS), so the refundsOwed word reads overdue once a
// buyer's refund has been owed longer than 5 days (src/refunds-owed-word.js
// OWED_REFUND_OVERDUE_DAYS): from the refund ledger (refundAlarmStatus) and
// from the card report refunds, read on a fake clock with controls at 4 and
// 6 days. The server composes the word with the shared function.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";

const L = await import("../src/refund-ledger.js");
const { refundsOwedWord, OWED_REFUND_OVERDUE_DAYS } = await import("../src/refunds-owed-word.js");
const { OWED_REFUND_REVIEW_DAYS, FAILED_CALL_TEXT, SETTLE_FIRST_TEXT } = await import("../src/settle-first-copy.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DAY = 86_400_000;

ok(OWED_REFUND_OVERDUE_DAYS === 5 && OWED_REFUND_REVIEW_DAYS === 7 && OWED_REFUND_OVERDUE_DAYS < OWED_REFUND_REVIEW_DAYS,
  `the word pages (day ${OWED_REFUND_OVERDUE_DAYS}) before the promised review passes (day ${OWED_REFUND_REVIEW_DAYS})`);
ok([FAILED_CALL_TEXT, SETTLE_FIRST_TEXT].every((t) => t.includes(`An owed refund is reviewed within ${OWED_REFUND_REVIEW_DAYS} days.`)), "both shared sentences state the review promise from the one constant");

// ---- the refund ledger, on a fake clock ------------------------------------
// A row's createdAt is the clock it was booked at; the alarm is read at T0 + n days.
await L.__resetRefunds();
const T0 = Date.now();
L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: "0x" + "01".repeat(32), httpStatus: 502 });
const at = (days) => L.refundAlarmStatus({ now: T0 + days * DAY + 1000, owedHours: 48, noticeMinutes: 15 });
const d4 = at(4), d6 = at(6);
ok(d4.status === "aging" && d4.overdueCount === 0, `control, 4 days owed: aging, not overdue (${d4.status}, ${d4.overdueCount})`);
ok(d6.status === "overdue" && d6.overdueCount === 1, `6 days owed: overdue (${d6.status}, ${d6.overdueCount})`);
ok(at(1 / 24).status === "owed", `control, an hour owed (past the notice): owed (${at(1 / 24).status})`);
// Our own synthetic row (a canary's) is not a buyer's refund: it ages, never overdue.
await L.__resetRefunds();
L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xburner", priceUsd: 0.01, tx: "0x" + "02".repeat(32), httpStatus: 502, synthetic: true });
ok(at(6).status === "aging" && at(6).overdueCount === 0, `control, a synthetic row owed 6 days ages and is never overdue (${at(6).status})`);
// A sending row past 30 minutes still reads stuck: the more specific word.
await L.__resetRefunds();
L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: "0x" + "03".repeat(32), httpStatus: 502 });
L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: "0x" + "04".repeat(32), httpStatus: 502 });
const id = L.listRefunds({ status: "owed" })[0].id;
L.claimRefundForSend(id);
ok(at(6).status === "stuck" && at(6).overdueCount === 1, `a stuck send still reads stuck, with the overdue count beside it (${at(6).status})`);
// A paid row is not owed.
await L.__resetRefunds();
L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: "0x" + "05".repeat(32), httpStatus: 502 });
L.markRefundPaid(L.listRefunds({ status: "owed" })[0].id, "0x" + "ee".repeat(32));
ok(at(6).status === "ok", `control, a repaid refund reads ok at 6 days (${at(6).status})`);

// ---- the composed word: ledger, card refunds, AWS --------------------------
const NOW = T0 + 30 * DAY;
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const W = (o) => refundsOwedWord({ noticeMinutes: 15, owedHours: 48, now: NOW, ...o });
ok(W({ ledger: { status: "overdue" }, card: [] }).status === "overdue", "the ledger's overdue is the word");
ok(W({ ledger: { status: "stuck" }, card: [{ at: ago(6) }] }).status === "stuck", "stuck stays the first word");
const c6 = W({ ledger: { status: "ok" }, card: [{ at: ago(6) }] });
const c4 = W({ ledger: { status: "ok" }, card: [{ at: ago(4) }] });
const c6p = W({ ledger: { status: "ok" }, card: [{ at: ago(6), pending: true }] });
ok(c6.status === "overdue" && c6.cardOverdue === 1 && c6.cardWord === "refused", `a card refund owed 6 days and not with Stripe: overdue (${c6.status})`);
ok(c4.status === "aging" && c4.cardOverdue === 0, `control, a card refund owed 4 days: aging (${c4.status})`);
ok(c6p.status === "aging" && c6p.cardOverdue === 0 && c6p.cardWord === "pending", `control, a card refund Stripe holds (pending) for 6 days is on its way back: aging, not overdue (${c6p.status})`);
// The words before this change are unchanged.
ok(W({ ledger: { status: "aging" }, card: [] }).status === "aging" && W({ ledger: { status: "owed" }, card: [] }).status === "owed"
  && W({ ledger: { status: "ok" }, card: [] }).status === "ok" && W({ ledger: { status: "ok" }, card: null }).status === "unknown"
  && W({ ledger: { status: "ok" }, card: [], aws: { status: "owed" } }).status === "owed" && W({ ledger: { status: "ok" }, card: [], aws: { status: "unknown" } }).status === "unknown",
  "control: ok, owed, aging and unknown read as before");
ok(W({ ledger: { status: "ok" }, card: [{ at: ago(0.0001) }] }).status === "ok", "control: a card refund inside the notice reads ok");

// The server composes the word with this function.
const srv = serverSource();
ok(/refundsOwedWord\(\{ ledger: r, card, aws, noticeMinutes, owedHours \}\)/.test(srv) && /refundAlarmStatus\(\{ owedHours, noticeMinutes, awaitingClaim, ownPayer: /.test(srv), "server.js reads refundsOwed from refundAlarmStatus and refundsOwedWord");
// The status Worker and the heartbeat page on overdue.
const worker = readFileSync(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
const hb = readFileSync(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
ok(/w === "overdue"/.test(worker) && /owed\|aging\|overdue\|stuck\)/.test(hb), "the status Worker and the heartbeat page on overdue");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
