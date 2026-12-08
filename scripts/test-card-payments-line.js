// The /revenue "card payments" line counts real card charges only: card
// reports, monitor subscription invoices and credit pack purchases, each once,
// in one count and one dollar figure (cardSales in src/sales-ledger.js). A
// call paid from credits spends a pack already counted there, so it is never
// a payment on that line; it stays a paid call in the public sales totals
// (/api/sales, salesSummary), which in turn never count the pack itself, so no
// public figure holds a pack's dollars and the calls it pays for together. A
// charge fully refunded, or held or lost in a dispute, leaves the line; a
// partly refunded one counts what was kept; a won dispute counts again. The
// marks come from the card processor's webhook (src/stripe-subscriptions.js),
// which names the subscription invoice a payment paid. Controls: on-chain
// figures and internal rows are untouched.
//
//   node scripts/test-card-payments-line.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "a402-cardline-"));
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
const sl = await import("../src/sales-ledger.js");
const { revenuePage } = await import("../src/revenue-live.js");
const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const near = (a, b) => Math.abs(a - b) < 1e-9;
const card = () => sl.cardSales({ days: 30 });
const ext = () => sl.salesSummary({ days: 30 }).totals;
const BUYER = "0x" + "4".repeat(40);
const page = (c) => revenuePage("https://agent402.tools", {
  asOf: "2026-12-01T00:00:00.000Z", rails: [{ rail: "Base", asset: "USDC", balance: 1, recent: [] }],
  allTime: { perChain: {}, allTimeInboundCount: 10, allTimeExternalCount: 4, allTimeExternalUsd: 0.5 }, card: c,
});
const lineOf = (html) => (html.match(/<p id="rvThroughput"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "";

try {
  // ---- empty ledger: no line, never a zero line ----
  {
    const c = card();
    ok(c.allTimeCount === 0 && c.allTimeUsd === 0 && c.creditPacks === 0 && c.lastAt === null, "an empty ledger reads zero card payments");
    ok(!/card payment/.test(lineOf(page(c))), "with no card payment the page prints no card line");
  }

  // ---- on-chain control, recorded first ----
  sl.recordSale({ slug: "echo", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0x" + "a".repeat(64), wire: "x402" });
  sl.recordSale({ slug: "hash", priceUsd: 0.002, rail: "usdc", network: "base", payer: BUYER, tx: "0x" + "b".repeat(64), wire: "x402" });
  const net0 = JSON.stringify(sl.externalByNetwork({ days: 30 }));
  const t0 = ext();

  // ---- one pack, nothing else: singular ----
  sl.recordSale({ slug: "credits:credits-20", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: "k1", tx: "pi_pack", wire: "stripe-checkout", creditsKey: "111111111111" });
  {
    const c = card();
    ok(c.allTimeCount === 1 && c.allTimeUsd === 20 && c.creditPacks === 1, "a credit pack purchase is a card payment");
    ok(/>1<\/strong> card payment \(\$20\.00\), not on-chain/.test(lineOf(page(c))), "one card payment reads singular");
  }

  // ---- the seeded mix ----
  sl.recordSale({ slug: "domain-audit", priceUsd: 9, rail: "card", network: "stripe", payer: null, tx: "pi_report", wire: "stripe-checkout" });
  sl.recordSale({ slug: "domain-monitor", priceUsd: 4, rail: "card", network: "stripe", payer: null, tx: "in_sub1", wire: "stripe-subscription" });
  sl.recordSale({ slug: "credits:credits-10", priceUsd: 10, rail: "card-prepaid", network: "stripe", payer: "k2", tx: "pi_packrefund", wire: "stripe-checkout", creditsKey: "222222222222" });
  sl.recordSale({ slug: "credits:credits-5", priceUsd: 5, rail: "card-prepaid", network: "stripe", payer: "k3", tx: "pi_packdispute", wire: "stripe-checkout", creditsKey: "333333333333" });
  for (let i = 0; i < 6; i++) sl.recordSale({ slug: "echo", priceUsd: 0.5, rail: "credits", network: "stripe", payer: "k1", tx: null, wire: "credits", creditsKey: "111111111111" });
  // An internal card checkout (our own) is never counted.
  sl.recordSale({ slug: "domain-audit", priceUsd: 9, rail: "card", network: "stripe", payer: null, tx: "pi_ours", wire: "stripe-checkout", synthetic: true });
  {
    const c = card();
    ok(c.allTimeCount === 5 && near(c.allTimeUsd, 48) && c.count === 5 && near(c.usd, 48), `report, invoice and three packs are five card payments, $48; the six credits calls and the internal row add nothing (${JSON.stringify(c)})`);
    ok(c.subscriptionInvoices === 1 && c.creditPacks === 3, "the breakdown names one invoice and three packs");
    ok(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(c.lastAt || ""), "the last payment time is truncated to the hour");
    const t = ext();
    // The public sales totals: the credits calls are paid calls (counted, with
    // dollars), the card report and invoice are sales, the packs are neither.
    ok(t.external.sales === t0.external.sales + 8 && near(t.external.revenueUsd, +(t0.external.revenueUsd + 9 + 4 + 3).toFixed(4)), `the public sales totals count the six credits calls and the two card sales, never a pack (${t.external.sales}, $${t.external.revenueUsd})`);
    ok(t.byRail["external:credits"] === 6 && t.byRail["external:card"] === 2 && !("external:card-prepaid" in t.byRail), "the public split names credits calls and card sales, and no pack row");
    ok(t.internal.sales === t0.internal.sales + 1, "the internal checkout is an internal sale");
  }

  // ---- refunds and disputes ----
  {
    ok(sl.markCardChargeReversed(["pi_packrefund"], { refundedUsd: 4 }) === 1, "a partial refund marks the pack");
    let c = card();
    ok(c.allTimeCount === 5 && near(c.allTimeUsd, 44), `a partly refunded pack counts what was kept ($48 -> $${c.allTimeUsd})`);
    ok(sl.markCardChargeReversed(["pi_packrefund"], { refundedUsd: 2 }) === 1 && near(card().allTimeUsd, 44), "a smaller running total never lowers the refunded amount");
    ok(sl.markCardChargeReversed(["pi_packrefund"], { refundedUsd: 10, fullyRefunded: true }) === 1, "a full refund marks the pack");
    c = card();
    ok(c.allTimeCount === 4 && near(c.allTimeUsd, 38) && c.creditPacks === 2, `a fully refunded pack leaves the line (${JSON.stringify(c)})`);
    ok(sl.markCardChargeReversed(["pi_packdispute"], { disputed: true }) === 1, "a dispute marks the pack");
    c = card();
    ok(c.allTimeCount === 3 && near(c.allTimeUsd, 33), "a disputed pack leaves the line while the dispute holds it");
    ok(sl.markCardDisputeClosed(["pi_packdispute"], { won: false }) === 0 && card().allTimeCount === 3, "a lost dispute keeps it out");
    ok(sl.markCardDisputeClosed(["pi_packdispute"], { won: true }) === 1 && card().allTimeCount === 4 && near(card().allTimeUsd, 38), "a won dispute counts it again");
    ok(sl.markCardChargeReversed(["pi_packdispute"], { disputed: true }) === 1 && card().allTimeCount === 3, "disputed again: out again");
    ok(sl.markCardChargeReversed([null, "0xnot-a-card-id", "pi_unknown"], { refundedUsd: 1 }) === 0 && sl.markCardChargeReversed(["pi_report"], {}) === 0, "an unknown payment, a non-card id or no reversal changes nothing");
    c = card();
    ok(c.allTimeCount === 3 && near(c.allTimeUsd, 33), "after it all: report $9, invoice $4, the $20 pack");
    ok(/>3<\/strong> card payments \(\$33\.00\), not on-chain/.test(lineOf(page(c))) && !/credits payment/.test(page(c)), "the page reads three card payments, $33.00, and never calls a credits call a payment");
    const t = ext();
    ok(t.external.sales === t0.external.sales + 8 && t.byRail["external:credits"] === 6 && near(t.external.revenueUsd, +(t0.external.revenueUsd + 16).toFixed(4)), "a refund or dispute changes no call count or call dollars: the credits calls stay paid calls");
  }

  // ---- on-chain control ----
  {
    const net0p = JSON.parse(net0), net1 = sl.externalByNetwork({ days: 30 });
    ok(net0p.base?.settlements === 2 && JSON.stringify(net1.base) === JSON.stringify(net0p.base), `the on-chain per-network figure is unchanged by every card row and mark (${JSON.stringify(net1.base)})`);
    ok(JSON.stringify(Object.keys(net1).filter((k) => k !== "stripe" && k !== "card").sort()) === JSON.stringify(Object.keys(net0p).sort()), "no on-chain network appears or leaves");
    ok(t0.byRail["external:usdc"] === 2 && ext().byRail["external:usdc"] === 2, "the public split's on-chain count is unchanged");
    // A reversal never reaches an on-chain row, even one whose id looks like a card payment.
    sl.recordSale({ slug: "echo", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "pi_lookalike", wire: "x402" });
    ok(sl.markCardChargeReversed(["pi_lookalike"], { fullyRefunded: true }) === 0 && ext().byRail["external:usdc"] === 3, "a non-card row with a card-like id is never marked");
    ok(sl.markCardChargeReversed([null, "0xnot-a-card-id", "pi_unknown"], { refundedUsd: 1 }) === 0 && sl.markCardChargeReversed(["pi_report"], {}) === 0, "an unknown payment, a non-card id or no reversal changes nothing");
  }

  // ---- the webhook names the invoice a payment paid ----
  {
    const reversed = [], closed = [];
    const stripe = { webhooks: { constructEvent: (body, sig, secret) => { if (sig !== "goodsig" || secret !== "whsec_test") throw new Error("bad signature"); return JSON.parse(body.toString()); } }, subscriptions: { retrieve: async (id) => ({ id, status: "active" }) } };
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    const subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: join(dir, "subs.json"),
      onInvoicePaid: ({ invoiceId, product, amountUsd }) => sl.recordSale({ slug: product || "monitor", priceUsd: amountUsd, rail: "card", network: "stripe", payer: null, tx: invoiceId, wire: "stripe-subscription" }),
      onChargeReversed: async (pi, type, reversal) => { reversed.push({ pi, type, reversal }); await sl.markCardChargeReversed([pi, ...(reversal?.invoiceIds || [])], type === "charge.dispute.created" ? { disputed: true } : { refundedUsd: reversal.amountRefundedCents / 100, fullyRefunded: reversal.fullyRefunded === true }); },
      onDisputeClosed: async (pi, o) => { closed.push({ pi, o }); await sl.markCardDisputeClosed([pi, ...(o?.invoiceIds || [])], { won: o.won === true }); },
    });
    const send = (ev) => subs.handleWebhook(Buffer.from(JSON.stringify(ev)), "goodsig");
    const c0 = card();
    await send({ id: "evt_i1", type: "invoice.paid", data: { object: { id: "in_web1", subscription: "sub_w", customer: "cus_w", amount_paid: 900, payment_intent: "pi_inv1" } } });
    await send({ id: "evt_i2", type: "invoice.paid", data: { object: { id: "in_web2", subscription: "sub_w", customer: "cus_w", amount_paid: 900, payment_intent: "pi_inv2" } } });
    ok(card().allTimeCount === c0.allTimeCount + 2 && near(card().allTimeUsd, c0.allTimeUsd + 18), "two paid invoices are two card payments");
    // The first month's charge is refunded: the charge names only its payment.
    await send({ id: "evt_r1", type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_inv1", amount: 900, amount_refunded: 900, refunded: true } } });
    ok(reversed.length === 1 && reversed[0].reversal.invoiceIds?.includes("in_web1") && !reversed[0].reversal.invoiceIds.includes("in_web2"), `the refund names the invoice its payment paid, and only that one (${JSON.stringify(reversed[0]?.reversal?.invoiceIds)})`);
    ok(card().allTimeCount === c0.allTimeCount + 1 && near(card().allTimeUsd, c0.allTimeUsd + 9), "the refunded month leaves the line; the other stays");
    await send({ id: "evt_d1", type: "charge.dispute.created", data: { object: { id: "dp_1", charge: "ch_2", payment_intent: "pi_inv2", amount: 900 } } });
    ok(card().allTimeCount === c0.allTimeCount, "a disputed month leaves the line");
    await send({ id: "evt_d2", type: "charge.dispute.closed", data: { object: { id: "dp_1", charge: "ch_2", payment_intent: "pi_inv2", status: "won" } } });
    ok(closed.length === 1 && closed[0].o.invoiceIds?.includes("in_web2") && card().allTimeCount === c0.allTimeCount + 1, "a won dispute names the invoice and counts it again");
    // A pack payment is matched by its PaymentIntent directly.
    await send({ id: "evt_r2", type: "charge.refunded", data: { object: { id: "ch_3", payment_intent: "pi_pack", amount: 2000, amount_refunded: 500, refunded: false } } });
    ok(near(card().allTimeUsd, c0.allTimeUsd + 9 - 5) && card().allTimeCount === c0.allTimeCount + 1, "a partial pack refund through the webhook takes off what went back");
  }

  // ---- the public shape stays aggregate ----
  {
    const c = card();
    const s = JSON.stringify(c);
    ok(Object.keys(c).sort().join(",") === "allTimeCount,allTimeUsd,count,creditPacks,days,lastAt,subscriptionInvoices,usd", `cardSales answers counts, dollars and an hour-truncated time only (${Object.keys(c)})`);
    ok(!/pi_|in_|k1|1111|cus_|@/.test(s), "no payment id, key, customer or email in it");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
