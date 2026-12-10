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
