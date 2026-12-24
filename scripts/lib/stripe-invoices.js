// A stand-in for Stripe's invoice reads in the shapes of the pinned version
// (src/stripe-api-version.js), for the suites that need one.
//   - An invoice names no PaymentIntent and no charge. Its `payments` come only
//     when the read asks for them (expand), the first ten with has_more.
//   - GET /v1/invoice_payments lists them all, by invoice or by PaymentIntent,
//     `limit` a page (10 unless asked), with starting_after.
//   - amount_paid is null on a payment that is not paid.
// docs.stripe.com/api/invoices/object, docs.stripe.com/api/invoice-payment
//
// `book` is { [invoiceId]: { amount_paid, status?, billing_reason?, payments? } }.
// A payment is { pi, cents, status?, type? }; an invoice without `payments` was
// paid by the one PaymentIntent it names as `payment_intent`.

const linesOf = (id, inv) => (inv.payments || (inv.payment_intent && inv.amount_paid > 0 ? [{ pi: inv.payment_intent, cents: inv.amount_paid }] : []))
  .map((p, i) => ({
    id: `inpay_${id}_${i + 1}`, object: "invoice_payment", created: 1_790_000_000 + i, currency: "usd", invoice: id, is_default: i === 0, livemode: false,
    amount_requested: p.cents, amount_paid: (p.status || "paid") === "paid" ? p.cents : null, status: p.status || "paid",
    payment: p.type === "payment_record" ? { type: "payment_record", payment_record: "prec_1" } : { type: "payment_intent", payment_intent: p.pi },
    status_transitions: { paid_at: (p.status || "paid") === "paid" ? 1_790_000_000 : null, canceled_at: p.status === "canceled" ? 1_790_000_000 : null },
  }));
const page = (rows, { limit = 10, starting_after } = {}) => {
  const from = starting_after ? rows.findIndex((r) => r.id === starting_after) + 1 : 0;
  const data = structuredClone(rows.slice(from, from + limit));
  return { object: "list", url: "/v1/invoice_payments", data, has_more: from + data.length < rows.length };
};

export function stripeInvoices(book, { reads = [] } = {}) {
  return {
    invoices: {
      retrieve: async (id, o = {}) => {
        reads.push({ invoice: id, expand: o.expand || [] });
        const inv = book[id];
        if (!inv) throw Object.assign(new Error("No such invoice"), { statusCode: 404, type: "StripeInvalidRequestError" });
        return {
          id, object: "invoice", currency: "usd", amount_paid: inv.amount_paid, amount_due: inv.amount_paid, status: inv.status || "paid", billing_reason: inv.billing_reason || "subscription_cycle",
          ...(o.expand?.includes("payments") ? { payments: page(linesOf(id, inv)) } : {}),
        };
      },
    },
    invoicePayments: {
      list: async (q = {}) => {
        reads.push({ list: q });
        const rows = Object.entries(book).flatMap(([id, inv]) => linesOf(id, inv))
          .filter((r) => (!q.invoice || r.invoice === q.invoice) && (!q.status || r.status === q.status) && (!q.payment || r.payment.payment_intent === q.payment.payment_intent));
        return page(rows, q);
      },
    },
  };
}
