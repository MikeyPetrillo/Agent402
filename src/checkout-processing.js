// A checkout whose delayed payment (a bank debit, a stablecoin transfer) is
// still processing: Stripe completed the session but the payment has not
// landed (status "complete", payment_status "unpaid"). Not unpaid: the
// checkout.session.async_payment_succeeded (or _failed) event decides it, so
// nothing is cached as unpaid and the thanks pages say "processing" and poll.
export const paymentProcessing = (session) => Boolean(session) && session.mode === "payment" && session.status === "complete" && session.payment_status === "unpaid";

/** Stripe says there is no such checkout session: the only failed read that is "not found". */
export const sessionMissing = (e) => e?.statusCode === 404 || e?.code === "resource_missing";
/** Any other failed read (no answer, a 5xx, a rate limit) decides nothing: the payment event is sent again (src/stripe-subscriptions.js retryEvent). */
export const sessionUnread = (e) => Object.assign(new Error("the checkout session could not be read; it is read again"), { statusCode: 503, retryEvent: true, code: e?.statusCode ? `stripe_${e.statusCode}` : String(e?.code || e?.type || "stripe_unread") });
