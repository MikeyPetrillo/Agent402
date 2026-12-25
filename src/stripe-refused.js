// What an error from a Stripe refund request says, and when the same request
// may be made again (docs.stripe.com/api/idempotent_requests and
// docs.stripe.com/error-low-level, read 2026-12-24).

const HOUR_MS = 3_600_000;
const GONE = new Set(["failed", "canceled"]);

/** Did Stripe refuse the request itself, so nothing was made and nothing will
 *  be under its key? A timeout, a lost connection, a 401, a 409, a 429 or a
 *  5xx does not say so: the same request is repeated under the same key. */
export const refusedByStripe = (e) => [400, 402, 404].includes(e?.statusCode) && !["StripeIdempotencyError", "StripeRateLimitError"].includes(e?.type);

/** Stripe keeps a key at least 24 hours, and then takes a request under it as
 *  a new one. From 23 hours after the first try, a request whose outcome is
 *  not known is repeated only when the payment's refunds were read (at
 *  `readAt`) an hour or more after the last try, so one it made is in them. */
export const tooSoonToRepeat = (tried, readAt) => Boolean(tried) && readAt - Number(tried.first) >= 23 * HOUR_MS && readAt - Number(tried.last) < HOUR_MS;

/** Every refund on a payment, page after page. Throws when Stripe cannot be read whole. */
export async function refundsOf(stripe, pi, asks = undefined) {
  let rows = [];
  for (let i = 0; i < 50; i++) {
    const page = await stripe.refunds.list({ payment_intent: pi, limit: 100, ...(rows.length ? { starting_after: rows.at(-1)?.id } : {}) }, ...(asks ? [asks] : []));
    if (!Array.isArray(page?.data)) break;
    rows = rows.concat(page.data);
    if (page.has_more !== true) return rows;
    if (!page.data.length) break;
  }
  throw new Error("a payment's refunds could not be read whole");
}
/** The refunds that stand on a payment (neither failed nor canceled). Throws when Stripe cannot be read. */
export async function liveRefundsOf(stripe, pi, asks = undefined) {
  return (await refundsOf(stripe, pi, asks)).filter((x) => x?.id && !GONE.has(x.status));
}
/** What the credits store reads of a refund (src/credits.js settleByRefunds). `request`: the key whose holder asked for it. */
export const refundRow = (x) => ({ id: x.id, amount: Number(x.amount) || 0, status: x.status, created: Number(x.created) || 0, request: x.metadata?.credits_refund_request || null });
