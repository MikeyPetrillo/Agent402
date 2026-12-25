// What paid an invoice, read whole from the card processor.
//
// Since API version 2025-03-31 an invoice names no PaymentIntent and no charge,
// and one invoice can be paid by several payments:
//   docs.stripe.com/changelog/basil/2025-03-31/add-support-for-multiple-partial-payments-on-invoices
// Its `payments` list is "not returned by default; request it with the expand
// request parameter" (docs.stripe.com/api/invoices/object), and holds "the
// first handful"; the whole list is GET /v1/invoice_payments, up to 100 a page
// with has_more (docs.stripe.com/api/invoice-payment/list). Webhook events
// carry no expanded field, so an event's invoice never names its payment.
// Read 2026-12-24 for the version src/stripe-api-version.js pins.
//
// Every read here answers the whole list or throws: an answer that is missing,
// cut short or does not add up to the invoice's own amount_paid is an error
// with `unread` (a word for it), never "no payment".

const PAGE = 100, MAX_PAGES = 50;
const STATUSES = new Set(["paid", "open", "canceled"]);
const idOf = (x) => (typeof x === "string" ? x : x?.id || null);
const isCents = (v) => Number.isSafeInteger(v) && v >= 0;
export const unread = (why) => Object.assign(new Error(`not read whole: ${why}`), { unread: why });

/** Every row of a list endpoint. `read` takes the paging parameters. */
export async function allPages(read) {
  let rows = [], after = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await read({ limit: PAGE, ...(after ? { starting_after: after } : {}) });
    if (!Array.isArray(page?.data) || typeof page.has_more !== "boolean") throw unread("list_shape");
    rows = rows.concat(page.data);
    if (!page.has_more) {
      if (rows.some((r) => !r?.id) || new Set(rows.map((r) => r.id)).size !== rows.length) throw unread("list_shape");
      return rows;
    }
    const last = page.data.at(-1)?.id;
    if (!last || last === after) throw unread("list_cut");
    after = last;
  }
  throw unread("list_too_long");
}

/**
 * An invoice and what paid it: { invoice, paid: [{ id, pi, cents }], open }.
 * `paid` adds up to the invoice's amount_paid, or this throws. `pi` is null
 * for a payment made outside a PaymentIntent (out of band, for one).
 */
export async function readInvoicePayments(stripe, invoiceId) {
  if (!invoiceId) throw unread("no_invoice");
  const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ["payments"] });
  if (invoice?.id !== invoiceId || !isCents(invoice.amount_paid)) throw unread("invoice_shape");
  const first = invoice.payments;
  const rows = Array.isArray(first?.data) && first.has_more === false ? first.data : await allPages((page) => stripe.invoicePayments.list({ invoice: invoiceId, ...page }));
  for (const r of rows) {
    if (!r?.id || !STATUSES.has(r.status) || idOf(r.invoice) !== invoiceId || (r.status === "paid" && !isCents(r.amount_paid))) throw unread("payment_shape");
  }
  const paid = rows.filter((r) => r.status === "paid" && r.amount_paid > 0).map((r) => ({ id: r.id, pi: idOf(r.payment?.payment_intent), cents: r.amount_paid }));
  if (paid.reduce((n, p) => n + p.cents, 0) !== invoice.amount_paid) throw unread("payments_do_not_add_up");
  return { invoice, paid, open: rows.filter((r) => r.status === "open") };
}

/** The ids of the invoices a PaymentIntent paid (none for a payment that paid no invoice). */
export async function invoicesOfPayment(stripe, pi, options = {}) {
  const rows = await allPages((page) => stripe.invoicePayments.list({ payment: { type: "payment_intent", payment_intent: pi }, status: "paid", ...page }, options));
  const ids = rows.map((r) => idOf(r.invoice));
  if (ids.some((x) => !x)) throw unread("payment_shape");
  return [...new Set(ids)];
}
