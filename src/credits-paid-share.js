// The paid share of a credits key: a leaf module, so the unclaimed-property
// report (src/refund-dormancy.js) values a balance the way a refund does
// without importing the credits store (src/credits.js re-exports these).

/** The credits (cents) one payment loaded. */
export const creditCentsOf = (pay) => Number(pay?.creditCents ?? pay?.cents) || 0;
/** The share of a key's credits that was paid for (null: all of it, no discounted payment). A debit's sale is booked at that share. */
export const paidShareOf = (rec) => {
  // A starter balance (src/credits-starter.js) is promotional credit: none of it was paid for.
  if (rec?.starter) return 0;
  const pays = Array.isArray(rec?.payments) ? rec.payments : [];
  // Two balances combined into one (src/credits-combine.js): their unspent
  // credits count at what was paid for them then, a later top-up beside it.
  const mix = Number(rec?.paidMix?.credit) > 0 ? rec.paidMix : null;
  if (mix) {
    const later = pays.filter((p) => p && p.usedMicro == null);
    const all = Number(mix.credit) + later.reduce((a, p) => a + creditCentsOf(p) * 10_000, 0);
    return Math.min(1, ((Number(mix.paid) || 0) + later.reduce((a, p) => a + (Number(p.cents) || 0) * 10_000, 0)) / all);
  }
  if (!pays.some((p) => p && p.creditCents != null)) return null;
  const credit = pays.reduce((a, p) => a + creditCentsOf(p), 0);
  const paid = pays.reduce((a, p) => a + (Number(p.cents) || 0), 0);
  return credit > 0 ? Math.min(1, paid / credit) : null;
};
/** The cash value (micro-USD) of a key's unspent balance: the share of it
 *  that was paid for. Credits loaded free under a promotion code, and a
 *  starter balance, have none, so they are never reported or remitted as
 *  unclaimed property. */
export const cashValueMicroOf = (rec) => {
  const bal = Number(rec?.balanceMicro) || 0;
  const share = paidShareOf(rec);
  return share == null ? bal : Math.round(bal * share);
};
