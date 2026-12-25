// A Stripe stub whose charges stand as their last charge.refunded event told:
// the webhook reads the charge and never the event's own total
// (src/stripe-subscriptions.js), so a suite that sends such an event answers
// that read with this (and a refund as its last event told). `refunds` stays the stub's own when it has one.
export function chargesAsTold(stripe) {
  const told = new Map(), read = stripe.webhooks.constructEvent.bind(stripe.webhooks);
  return {
    ...stripe,
    webhooks: { ...stripe.webhooks, constructEvent: (...a) => { const e = read(...a); if (e?.type === "charge.refunded") told.set(e.data.object.id, e.data.object); if (e?.data?.object?.object === "refund") told.set(e.data.object.id, e.data.object); return e; } },
    charges: { retrieve: async (id) => { if (!told.has(id)) throw Object.assign(new Error("No such charge"), { statusCode: 404 }); return { object: "charge", ...told.get(id) }; } },
    refunds: stripe.refunds || { list: async () => ({ object: "list", data: [], has_more: false }), retrieve: async (id) => ({ ...told.get(id) }) },
  };
}
