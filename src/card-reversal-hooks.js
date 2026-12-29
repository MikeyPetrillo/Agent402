// The Stripe webhook's reversal hooks (src/stripe-subscriptions.js
// onChargeReversed, onDisputeClosed), as server.js wires them. A refunded or
// disputed payment first marks the card sale it paid for (a report, a monitor
// invoice or a credit pack) in the sale ledger, so the /revenue card payments
// line counts only what was kept; then a credits pack's balance follows the
// reversal. A dispute closed: won counts the sale again and gives back what it
// alone held; lost takes the disputed payment off the balance. The ledger mark
// never breaks the webhook; a store that did not answer leaves the event to be
// sent again. No store is read at import: the ledger calls and the
// credits store are passed in (scripts/test-card-payments-line.js drives these
// same hooks).

/**
 * @param {object} deps
 * @param {(ids: string[], o: object) => any} deps.markCardChargeReversed
 * @param {(ids: string[], o: object) => any} deps.markCardDisputeClosed
 * @param {() => any} deps.credits the credits store, read at call time (null when off)
 * @param {() => any} [deps.sellerAds] the seller ads (src/seller-ads.js): an ad follows its own payment
 * @param {(line: string) => void} [deps.log]
 */
// A store that did not answer (an ad's, or the credits') must not lose the
// event: the error is marked so the webhook is not acknowledged and Stripe
// sends it again. What ran before it is the same twice: the ledger marks set
// values, an ad's store answers a repeat the same, and the credits write either
// landed whole or not at all, by the charge's running total and the dispute's id.
const resend = (e) => { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { retryEvent: true }); };
const totalOf = (r) => ({ refundedUsd: r?.amountRefundedCents == null ? null : Number(r.amountRefundedCents) / 100, fullyRefunded: r?.fullyRefunded === true, ...(r?.chargeCents > 0 ? { chargedUsd: r.chargeCents / 100 } : {}) });
// The credits' (and the card reports') own: one line with the error's short code (never its message,
// which can carry a key, an email or an amount).
const codeOf = (e) => { const c = String(e?.code || e?.name || "error"); return /^\w{1,40}$/.test(c) ? c : "error"; };
const notStored = (log, what) => (e) => { log(`${what} was not stored (${codeOf(e)}); the event is left for Stripe to send again`); return resend(e); };
const creditsFailed = (log, what) => notStored(log, `[credits] ${what}`);

/** A paid credits session, claimed from the webhook. The claim issues once, so one that failed is made again on the next delivery. */
export async function claimPaidCredits(credits, sessionId, { log = console.warn } = {}) {
  try { return await credits.claim(sessionId, { event: true }); } catch (e) { return creditsFailed(log, "a paid purchase")(e); }
}
/** A paid card report, started from the webhook: resolves once the store holds its claim, which one job alone can take, so a repeat makes and mails nothing more. */
export async function fulfillPaidReport(humanCheckout, sessionId, { log = console.warn } = {}) {
  try { return await humanCheckout.fulfill(sessionId, { fresh: true }); } catch (e) { return notStored(log, "[human-checkout] a paid report")(e); }
}
export function createCardReversalHooks({ markCardChargeReversed, markCardDisputeClosed, credits, sellerAds = () => null, log = console.warn }) {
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
      try { return c ? await c.disableByPaymentIntent(paymentIntent, disputed ? "disputed" : "refunded", reversal) : null; } catch (e) { return creditsFailed(log, disputed ? "a dispute" : "a refund")(e); }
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
      try { return c ? await c.disputeClosed(paymentIntent, outcome) : null; } catch (e) { return creditsFailed(log, "a closed dispute")(e); }
    },
  };
}
