// A checkout whose delayed payment (a bank debit, a stablecoin transfer) is
// still processing: Stripe completed the session but the payment has not
// landed (status "complete", payment_status "unpaid"). Not unpaid: the
// checkout.session.async_payment_succeeded (or _failed) event decides it, so
// nothing is cached as unpaid and the thanks pages say "processing" and poll.
export const paymentProcessing = (session) => Boolean(session) && session.mode === "payment" && session.status === "complete" && session.payment_status === "unpaid";
