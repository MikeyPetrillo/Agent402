// Repay one owed credits debt to the balance it was charged to: the operator's
// POST /__operator/credits/repay, called by a person, never on a schedule.
//
// PAID ONCE. The balance and the debt are two stores, so the key's own record
// remembers each debt repaid to it (src/credits.js repayDebt, under the key's
// lock): a second request, a retry after a crash between the two writes and
// another replica find the debt there and only finish marking the row. The row
// is claimed first, so a resend of the same payment never voids it meanwhile.
import { refundRowFresh, refundRowUpdate } from "./refund-ledger.js";
import { listedForReport } from "./refund-dormancy.js";

// The note of a row this claimed: a row being sent any other way is left alone.
export const REPAY_CLAIM_NOTE = "credits repay: repeat the repay to finish it, do not release or void this row";
const WRITE_LOST = "the refund ledger did not confirm a write; send the same request again, the balance is never credited twice";
const refused = (reason, code = 409) => ({ code, body: { error: reason } });

/** @returns {Promise<{code:number, body:object}>} throws when a store cannot be read or written */
export async function repayCreditsDebt({ id, live = false, credits }) {
  const row = await refundRowFresh(id);
  if (!row) return refused("no debt with that id", 404);
  if (row.network !== "credits") return refused(`that debt is not a credits debt (${row.network || "no network"})`);
  if (row.status === "paid") return refused("that debt is already paid");
  const resumed = row.status === "sending" && row.note === REPAY_CLAIM_NOTE;
  if (row.status !== "owed" && !resumed) return refused(`that debt is not owed (${row.status})`);
  if (!resumed && listedForReport(row)) return refused("that debt is listed for the unclaimed-property report; remit it instead");
  const repay = (write) => credits.repayDebt(row.payer, { debt: row.evidence, usd: row.priceUsd, slug: row.slug, write });
  const answer = (r) => ({ code: 200, body: { ok: true, live, id: row.id, ...r } });
  if (!live || !resumed) {
    const plan = await repay(false);
    if (plan.refused) return refused(plan.refused);
    if (!live) return answer(plan);
    const claim = await refundRowUpdate({ id: row.id, action: "claim", note: REPAY_CLAIM_NOTE });
    if (claim === "store_failed") return refused(WRITE_LOST, 503);
    if (claim !== "updated") return refused("that debt was taken by another request; read it, then send this again if it is not paid");
  }
  const done = await repay(true);
  if (done.refused) {
    await refundRowUpdate({ id: row.id, action: "release", note: `credits repay refused: ${done.refused}` });
    return refused(done.refused);
  }
  const paid = await refundRowUpdate({ id: row.id, action: "paid", tx: `credits-repay:${row.id}`, note: "repaid to the credits balance" });
  if (paid === "updated" || (await refundRowFresh(row.id))?.status === "paid") return answer(done);
  return refused(WRITE_LOST, 503);
}
