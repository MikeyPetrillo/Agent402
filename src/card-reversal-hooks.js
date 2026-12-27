// The Stripe webhook's reversal hooks (src/stripe-subscriptions.js
// onChargeReversed, onDisputeClosed), as server.js wires them. A refunded or
// disputed payment first marks the card sale it paid for (a report, a monitor
// invoice or a credit pack) in the sale ledger, so the /revenue card payments
// line counts only what was kept; then a credits pack's balance follows the
// reversal. A dispute closed: won counts the sale again and gives back what it
// alone held; lost takes the disputed payment off the balance. Accounting never
// breaks the webhook. No store is read at import: the ledger calls and the
// credits store are passed in (scripts/test-card-payments-line.js drives these
// same hooks).

/**
 * @param {object} deps
 * @param {(ids: string[], o: object) => any} deps.markCardChargeReversed
 * @param {(ids: string[], o: object) => any} deps.markCardDisputeClosed
 * @param {() => any} deps.credits the credits store, read at call time (null when off)
 * @param {() => any} [deps.sellerAds] the seller ads (src/seller-ads.js): an ad follows its own payment
 */
// An ad's store that did not answer must not lose the event: the error is
// marked so the webhook is not acknowledged and Stripe sends it again. The
// credits hook has not run then, so it still runs once; the ledger marks before
// it set values and are the same twice.
const resend = (e) => { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { retryEvent: true }); };
const totalOf = (r) => ({ refundedUsd: r?.amountRefundedCents == null ? null : Number(r.amountRefundedCents) / 100, fullyRefunded: r?.fullyRefunded === true, ...(r?.chargeCents > 0 ? { chargedUsd: r.chargeCents / 100 } : {}) });
export function createCardReversalHooks({ markCardChargeReversed, markCardDisputeClosed, credits, sellerAds = () => null }) {
  return {
    // A refund failed, or none stands: the sale follows the charge's total as it was read (it may go down). Nothing else moves.
    // A credits key held for this charge's reading is held no longer, and a refund by hand that failed after its
    // credit left the key is owed (src/credits.js releaseUnreadRefund, handRefundFell): a store that does not
    // answer leaves the event unacknowledged.
    onChargeTotal: async (paymentIntent, reversal) => {
      try { await markCardChargeReversed([paymentIntent, ...(reversal?.invoiceIds || [])], totalOf(reversal)); } catch { /* accounting never breaks the webhook */ }
      const c = credits();
      if (!c) return;
      await c.releaseUnreadRefund?.(paymentIntent);
      const f = reversal?.failedRefund;
      if (f) await c.handRefundFell?.(paymentIntent, { id: f.id, amountCents: f.amountCents, totalCents: reversal.amountRefundedCents });
    },
    // A refund was told of and its charge could not be read: the credit it names is not spent meanwhile.
    onRefundUnread: async (paymentIntent, said) => { await credits()?.holdUnreadRefund?.(paymentIntent, said); },
    onChargeReversed: async (paymentIntent, type, reversal) => {
      const disputed = type === "charge.dispute.created";
      try {
        await markCardChargeReversed([paymentIntent, ...(reversal?.invoiceIds || [])], disputed
          ? { disputed: true }
          : totalOf(reversal));
      } catch { /* accounting never breaks the webhook */ }
      if (await sellerAds()?.paymentReversed(paymentIntent, type, reversal).catch(resend)) return null;
      const c = credits();
      return c ? c.disableByPaymentIntent(paymentIntent, disputed ? "disputed" : "refunded", reversal) : null;
    },
    // charge.dispute.funds_withdrawn: the credits key is frozen when no
    // dispute on the payment is recorded yet (a create that never arrived);
    // the sale ledger is marked by the create and the close alone.
    onDisputeFundsWithdrawn: async (paymentIntent, o) => {
      const c = credits();
      return c && typeof c.disputeFundsWithdrawn === "function" ? c.disputeFundsWithdrawn(paymentIntent, o) : null;
    },
    onDisputeClosed: async (paymentIntent, outcome) => {
      try { await markCardDisputeClosed([paymentIntent, ...(outcome?.invoiceIds || [])], { won: outcome?.won === true }); } catch { /* accounting never breaks the webhook */ }
      if (await sellerAds()?.disputeClosed(paymentIntent, outcome).catch(resend)) return null;
      const c = credits();
      return c ? c.disputeClosed(paymentIntent, outcome) : null;
    },
  };
}
