// The scenario scripts/test-refunds-overdue-lightning.js (the SQLite ledger,
// the in-memory claim store) and scripts/test-refunds-overdue-lightning-pg.js
// (both in Postgres) run: an owed Lightning refund waiting on its buyer's
// claim is not overdue; one whose claimed invoice is live (our send), one the
// claim store does not hold and one that is held stay overdue; every other
// debt reads as before. The modules come from the caller, so this file reads
// no src/ module and no environment of its own.
import { randomBytes } from "node:crypto";

const DAY = 86_400_000;

/**
 * @param {object} o
 * @param {object} o.L - src/refund-ledger.js
 * @param {object} o.R - src/lightning-refunds.js
 * @param {object} o.B - src/bolt11.js
 * @param {object} o.store - a lightning invoice store (createLightningInvoiceStore)
 * @param {(cond: boolean, msg: string) => void} o.ok
 * @param {() => Promise<void>} o.reset - empties the refund ledger
 */
export async function runLightningOverdueScenario({ L, R, B, store, ok, reset }) {
  const T0 = Date.now();
  const D6 = T0 + 6 * DAY + 1000;
  const key = randomBytes(32);
  const hash = () => randomBytes(32).toString("hex");
  const invoiceAt = (paymentHash, timestampSec, expirySeconds) => B.encodeBolt11({ network: "regtest", amountMsat: 100_000n, timestamp: timestampSec, paymentHash, description: "refund", expirySeconds, privateKey: key });
  const mint = async (h) => store.record({ paymentHash: h, network: "regtest", invoice: invoiceAt(hash(), Math.floor(T0 / 1000), 600), sats: 100, usdQuote: 0.1, rateUsd: 100_000, rateAt: T0, route: "POST /api/x", slug: "x", createdAt: T0, expiresAt: T0 + 600_000 });
  const owe = async (h) => { await L.recordRefundOwed({ slug: "x", network: "lightning", payer: null, priceUsd: 0.1, tx: h, httpStatus: 502, wire: "mpp" }); };
  // What server.js does: the overdue Lightning hashes, then the claim store.
  const read = async (now = D6) => {
    const hashes = L.overdueLightningEvidence({ now });
    const awaitingClaim = hashes.length ? await R.refundsAwaitingClaim({ store, hashes, now }) : null;
    return L.refundAlarmStatus({ owedHours: 48, noticeMinutes: 15, now, awaitingClaim });
  };

  // ---- one unclaimed Lightning debt: owed and aging, never overdue ----------
  await reset();
  const unclaimed = hash();
  await mint(unclaimed);
  await owe(unclaimed);
  const plain = L.refundAlarmStatus({ owedHours: 48, noticeMinutes: 15, now: D6 });
  ok(plain.status === "overdue" && plain.overdueCount === 1, `control, without the claim store's answer the debt reads overdue (${plain.status})`);
  const r1 = await read();
  ok(r1.status === "aging" && r1.overdueCount === 0 && r1.awaitingClaimCount === 1 && r1.agingCount === 1, `an unclaimed Lightning debt at 6 days: aging, not overdue, still counted owed (${JSON.stringify({ s: r1.status, o: r1.overdueCount, w: r1.awaitingClaimCount, a: r1.agingCount })})`);
  ok(L.overdueLightningEvidence({ now: T0 + 4 * DAY }).length === 0 && (await read(T0 + 4 * DAY)).status === "aging", "control, at 4 days nothing is overdue and the claim store is not read for it");

  // ---- the claim store's other answers ---------------------------------------
  // A claimed invoice still payable: the send is ours, so overdue.
  const claimedLive = hash();
  await mint(claimedLive);
  await store.setRefundInvoice(claimedLive, invoiceAt(hash(), Math.floor((D6 - 100_000) / 1000), 7 * 24 * 3600), T0);
  await owe(claimedLive);
  const r2 = await read();
  ok(r2.status === "overdue" && r2.overdueCount === 1 && r2.awaitingClaimCount === 1, `a claimed refund with a live invoice is ours to send: overdue (${r2.status}, ${r2.overdueCount})`);
  // A claimed invoice that expired: the buyer may claim again, so it waits on the buyer.
  await reset();
  const claimedExpired = hash();
  await mint(claimedExpired);
  await store.setRefundInvoice(claimedExpired, invoiceAt(hash(), Math.floor(T0 / 1000), 3600), T0);
  await owe(claimedExpired);
  const r3 = await read();
  ok(r3.status === "aging" && r3.awaitingClaimCount === 1, `a claimed invoice that expired waits on the buyer's new claim: aging (${r3.status})`);
  // A debt the claim store does not hold: nothing says the buyer is the wait.
  const unknown = hash();
  await owe(unknown);
  const r4 = await read();
  ok(r4.status === "overdue" && r4.overdueCount === 1, `a Lightning debt with no row in the claim store stays overdue (${r4.status}, ${r4.overdueCount})`);
  // A held payment (a person's decision) stays ours.
  await reset();
  const held = hash();
  await mint(held);
  await store.hold(held, { reason: "region", now: T0 });
  await owe(held);
  const r5 = await read();
  ok(r5.status === "overdue" && r5.awaitingClaimCount === 0, `a held Lightning payment is a decision of ours: overdue (${r5.status})`);

  // ---- the claim window: past it, an unclaimed refund is held as unclaimed ----
  {
    await reset();
    const DAYS = 90;
    const sweep = (now) => R.sweepUnclaimedLightningRefunds({ store, pastClaim: L.lightningPastClaim, markUnclaimed: L.markRefundUnclaimed, now });
    const preimage = randomBytes(32).toString("hex");
    const { paymentHashOfPreimage } = B;
    const late = paymentHashOfPreimage(preimage);
    await mint(late);
    await owe(late);
    const row = L.refundByEvidence(late);
    ok(Number(row?.claimBy) === Number(row?.createdAt) + DAYS * DAY, `an owed Lightning refund records its claim deadline, ${DAYS} days after it is booked (${row?.claimBy ? new Date(row.claimBy).toISOString() : "none"})`);
    const evm = "0x" + randomBytes(32).toString("hex");
    await L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: evm, httpStatus: 502 });
    ok(L.refundByEvidence(evm)?.claimBy == null, "control: a debt on any other network records no claim deadline");
    const before = T0 + (DAYS - 1) * DAY;
    ok((await sweep(before)).moved === 0 && L.refundByEvidence(late).status === "owed", "inside the window the sweep moves nothing: the refund stays owed");
    const secret = "claim-window-test-secret";
    const judge = (now) => R.judgeRefundClaim({ preimage, offerProof: R.lightningRefundToken(late, secret), invoice: "lnbc1" }, { store, refundByEvidence: L.refundByEvidence, network: "regtest", now, secret });
    const inside = await judge(before);
    ok(inside.status !== 409 || inside.body?.refund !== "unclaimed", `control: a claim inside the window is judged as before (${inside.status})`);
    const after = T0 + (DAYS + 1) * DAY;
    const lateJudged = await judge(after);
    ok(lateJudged.status === 400 && lateJudged.body?.refund !== "unclaimed", `a claim after the window is judged as before, not refused for its date (${lateJudged.status} ${lateJudged.body?.error})`);
    // Past the window and swept to unclaimed, a valid claim is still accepted and owed again.
    const pre2 = randomBytes(32).toString("hex");
    const late2 = paymentHashOfPreimage(pre2);
    await mint(late2);
    await owe(late2);
    // A refund whose buyer claimed it with a live invoice is ours to send: it stays owed.
    const ours = hash();
    await mint(ours);
    await store.setRefundInvoice(ours, invoiceAt(hash(), Math.floor((after - 100_000) / 1000), 7 * 24 * 3600), T0);
    await owe(ours);
    const s1 = await sweep(after);
    ok(s1.moved === 2 && s1.checked === 3, `past the window the sweep moves the two unclaimed refunds only (${JSON.stringify(s1)})`);
    const moved = L.refundByEvidence(late);
    ok(moved.status === "unclaimed" && /unclaimed property/.test(moved.note || ""), `the unclaimed refund reads unclaimed, held as unclaimed property (${moved.status}: ${moved.note})`);
    ok(L.refundByEvidence(ours).status === "owed", "a claimed refund past the window stays owed (our send)");
    ok((await sweep(after)).moved === 0, "the sweep is idempotent");
    ok(L.refundByEvidence(late2).status === "unclaimed", "the second late refund was swept to unclaimed too");
    const goodInvoice = invoiceAt(hash(), Math.floor(after / 1000), 7 * 24 * 3600);
    const judge2 = (now, reopenUnclaimed = L.reopenUnclaimedRefund) => R.judgeRefundClaim({ preimage: pre2, offerProof: R.lightningRefundToken(late2, secret), invoice: goodInvoice }, { store, refundByEvidence: L.refundByEvidence, network: "regtest", now, secret, reopenUnclaimed });
    const noLedger = await judge2(after, null);
    ok(noLedger.status === 503 && L.refundByEvidence(late2).status === "unclaimed" && !(await store.get(late2))?.refundInvoice, `control: with no ledger to reopen it the claim keeps nothing and asks for a retry (${noLedger.status})`);
    const reclaimed = await judge2(after + 2 * DAY);
    const reopened = L.refundByEvidence(late2);
    ok(reclaimed.status === 200 && reclaimed.body?.claimed === true && reclaimed.body?.refund === "owed" && reopened.status === "owed" && /owed again/.test(reopened.note || ""), `a valid claim on an unclaimed refund is accepted and the refund is owed again (${reclaimed.status} ${reopened.status})`);
    ok((await sweep(after + 2 * DAY)).moved === 0 && L.refundByEvidence(late2).status === "owed", "the reopened refund carries a live claimed invoice, so the sweep leaves it owed for the send");
    ok(L.listRefunds({ status: "owed" }).some((r) => r.evidence === late2), "a refund run (owed rows) reaches the reopened refund");
    const st = await read(after);
    ok(st.unclaimedCount === 1 && st.overdueCount === 3, `the alarm leaves the unclaimed refund out of overdue and counts it for the operator (overdue ${st.overdueCount}: the EVM debt and our two sends; unclaimed ${st.unclaimedCount})`);
    ok(L.listRefunds({ status: "unclaimed" }).some((r) => r.evidence === moved.evidence) && !L.listRefunds({ status: "owed" }).some((r) => r.evidence === moved.evidence), "the operator lists it under unclaimed, and a refund run (owed rows) never sends it");
    ok((L.owedRowsCreatedBy(after) || []).some((r) => r.id === moved.id && r.status === "unclaimed"), "the unclaimed-property report reads it");
    const remitAt = moved.createdAt + 3 * 366 * DAY;
    ok((await L.markRefundRemitted(moved.id, "NC-TEST-1", "reported", remitAt)) === true && L.refundByEvidence(late).status === "remitted", "it is remitted as unclaimed property after the dormancy period, never kept");
    const remittedClaim = await R.judgeRefundClaim({ preimage, offerProof: R.lightningRefundToken(late, secret), invoice: invoiceAt(hash(), Math.floor(remitAt / 1000), 7 * 24 * 3600) }, { store, refundByEvidence: L.refundByEvidence, network: "regtest", now: remitAt, secret, reopenUnclaimed: L.reopenUnclaimedRefund });
    ok(remittedClaim.status === 409 && remittedClaim.body?.refund === "remitted" && /^https:\/\/www\.nccash\.com$/.test(remittedClaim.body?.claimFrom) && /claim it from that program/.test(remittedClaim.body?.error) && L.refundByEvidence(late).status === "remitted", `only a remitted refund refuses a claim, and says where to claim it (${remittedClaim.status} ${remittedClaim.body?.refund})`);
    // ---- a claim racing the sweep: one conditional update on the claim row decides ----
    {
      await reset();
      const live = () => invoiceAt(hash(), Math.floor((after - 100_000) / 1000), 7 * 24 * 3600);
      // The claim lands between the sweep's read and its close: the claim wins, the refund stays owed.
      const a = hash();
      await mint(a); await owe(a);
      const raced = new Proxy(store, { get: (t, k) => (k === "getMany" ? async (...x) => { const rowsRead = await t.getMany(...x); await t.setRefundInvoice(a, live(), after); return rowsRead; } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
      const s2 = await R.sweepUnclaimedLightningRefunds({ store: raced, pastClaim: L.lightningPastClaim, markUnclaimed: L.markRefundUnclaimed, now: after });
      ok(s2.moved === 0 && L.refundByEvidence(a).status === "owed" && (await store.get(a))?.refundInvoice && (await store.get(a))?.refundClosedAt == null, `a claim saved after the sweep read the row wins: the refund stays owed with its invoice (${JSON.stringify(s2)}, ${L.refundByEvidence(a).status})`);
      // The sweep closes and moves the row between the claim's checks and its save: the claim
      // reopens the window in its save and the refund is owed again with its invoice.
      await reset();
      const pre2 = randomBytes(32).toString("hex");
      const b = B.paymentHashOfPreimage(pre2);
      await mint(b); await owe(b);
      const secret2 = "claim-race-secret";
      const racedClaim = new Proxy(store, { get: (t, k) => (k === "setRefundInvoice" ? async (...x) => { await R.sweepUnclaimedLightningRefunds({ store: t, pastClaim: L.lightningPastClaim, markUnclaimed: L.markRefundUnclaimed, now: after }); return t.setRefundInvoice(...x); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
      const rinv = invoiceAt(hash(), Math.floor((before - 100_000) / 1000), 7 * 24 * 3600);
      const j = await R.judgeRefundClaim({ preimage: pre2, offerProof: R.lightningRefundToken(b, secret2), invoice: rinv }, { store: racedClaim, refundByEvidence: L.refundByEvidence, network: "regtest", now: before, secret: secret2, reopenUnclaimed: L.reopenUnclaimedRefund });
      const crow = await store.get(b);
      ok(j.status === 200 && j.body?.refund === "owed" && crow?.refundInvoice === rinv && crow?.refundClosedAt == null && L.refundByEvidence(b).status === "owed", `a claim whose save lands after the sweep closed the row reopens it: owed with its invoice (${j.status} ${j.body?.refund}; invoice ${crow?.refundInvoice ? "saved" : "none"}; ${L.refundByEvidence(b).status})`);
      // The claim lands whole between the sweep's close and its move: the sweep undoes its move.
      await reset();
      const pre3 = randomBytes(32).toString("hex");
      const c3 = B.paymentHashOfPreimage(pre3);
      await mint(c3); await owe(c3);
      let j3 = null;
      const rinv3 = invoiceAt(hash(), Math.floor((before - 100_000) / 1000), 7 * 24 * 3600);
      const midSweep = new Proxy(store, { get: (t, k) => (k === "closeRefundClaim" ? async (...x) => { const closed = await t.closeRefundClaim(...x); j3 = await R.judgeRefundClaim({ preimage: pre3, offerProof: R.lightningRefundToken(c3, secret2), invoice: rinv3 }, { store, refundByEvidence: L.refundByEvidence, network: "regtest", now: before, secret: secret2, reopenUnclaimed: L.reopenUnclaimedRefund }); return closed; } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
      const s3 = await R.sweepUnclaimedLightningRefunds({ store: midSweep, pastClaim: L.lightningPastClaim, markUnclaimed: L.markRefundUnclaimed, reopenUnclaimed: L.reopenUnclaimedRefund, now: after });
      const c3row = await store.get(c3);
      ok(j3?.status === 200 && s3.moved === 0 && L.refundByEvidence(c3).status === "owed" && c3row?.refundInvoice === rinv3 && c3row?.refundClosedAt == null, `a claim saved between the sweep's close and its move keeps the refund owed (${j3?.status}, ${JSON.stringify(s3)}, ${L.refundByEvidence(c3).status})`);
      const noUndo = await R.sweepUnclaimedLightningRefunds({ store, pastClaim: L.lightningPastClaim, markUnclaimed: L.markRefundUnclaimed, reopenUnclaimed: L.reopenUnclaimedRefund, now: after });
      ok(noUndo.moved === 0 && L.refundByEvidence(c3).status === "owed", "control: the next sweep leaves the claimed refund owed (our send)");
      // Concurrent: many claims and the sweep at once; never a saved invoice on an unclaimed row.
      await reset();
      const many = [];
      for (let i = 0; i < 8; i++) { const h = hash(); await mint(h); await owe(h); many.push(h); }
      await Promise.all([R.sweepUnclaimedLightningRefunds({ store, pastClaim: L.lightningPastClaim, markUnclaimed: L.markRefundUnclaimed, now: after }), ...many.map((h) => store.setRefundInvoice(h, live(), after))]);
      let bad = 0;
      for (const h of many) { const c = await store.get(h); const st = L.refundByEvidence(h).status; if (st === "unclaimed" && c?.refundInvoice) bad++; if (st === "owed" && c?.refundClosedAt != null && !c?.refundInvoice) bad++; }
      ok(bad === 0, `claims racing the sweep in parallel: no unclaimed row carries a saved invoice (${bad} bad of ${many.length})`);
    }
    await reset();
    const solo = hash();
    await mint(solo);
    await owe(solo);
    await sweep(after);
    const only = await read(after);
    ok(only.status === "ok" && only.unclaimedCount === 1 && only.agingCount === 0, `with only an unclaimed refund on the books no word pages (${only.status})`);
  }

  // ---- every other debt reads as before --------------------------------------
  await reset();
  const lnWaiting = hash();
  await mint(lnWaiting);
  await owe(lnWaiting);
  await L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: "0x" + randomBytes(32).toString("hex"), httpStatus: 502 });
  const r6 = await read();
  ok(r6.status === "overdue" && r6.overdueCount === 1 && r6.awaitingClaimCount === 1, `control, an EVM debt beside an unclaimed Lightning one is overdue (${r6.status}, ${r6.overdueCount})`);
  // A hash that is not an overdue Lightning debt counts for nothing.
  await reset();
  await L.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: "0x" + randomBytes(32).toString("hex"), httpStatus: 502 });
  const stray = L.refundAlarmStatus({ owedHours: 48, noticeMinutes: 15, now: D6, awaitingClaim: new Set([hash(), unclaimed]) });
  ok(stray.status === "overdue" && stray.overdueCount === 1 && stray.awaitingClaimCount === 0, `control, a set naming no overdue Lightning debt changes nothing (${stray.status}, ${stray.awaitingClaimCount})`);
  // A repaid Lightning debt is not owed at all.
  await reset();
  const paid = hash();
  await mint(paid);
  await owe(paid);
  await L.markRefundPaid(L.listRefunds({ status: "owed" })[0].id, "lightning-preimage");
  ok((await read()).status === "ok", "control, a repaid Lightning refund reads ok");
}
