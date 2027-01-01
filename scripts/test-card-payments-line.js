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
// figures and internal rows are untouched. The operator pack figures
// (cardSalesBySource, salesBySource) read packs by the same rule, and the
// operator backfill (src/card-reversal-backfill.js) is driven with a stub
// processor client only: it never reaches the live API here.
//
//   node scripts/test-card-payments-line.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripeInvoices } from "./lib/stripe-invoices.js";
import { chargesAsTold } from "./lib/stripe-charges.js";
import { createCardReversalHooks } from "../src/card-reversal-hooks.js";
import { waitUntil } from "./lib/wait-until.js";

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
  allTime: { perChain: {}, allTimeInboundCount: 10, allTimeExternalCount: 4, allTimeExternalUsd: 0.5,
    ...(c.allTimeCount ? { card: { count: c.allTimeCount, usd: c.allTimeUsd }, allTimeExternalAllCount: 4 + c.allTimeCount, allTimeExternalAllUsd: 0.5 + c.allTimeUsd } : {}) },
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
    ok(/>1<\/strong> card payment \(\$20\.00\) included above/.test(lineOf(page(c))), "one card payment reads singular");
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
    // The operator views read packs by the same rule as the public line.
    const by = sl.cardSalesBySource({ days: 30 });
    const packsOp = [by.noSource, ...Object.values(by.sources)].reduce((t, e) => ({ n: t.n + e.creditPacks, usd: t.usd + e.creditPacksUsd }), { n: 0, usd: 0 });
    ok(packsOp.n === c.creditPacks && packsOp.n === 1 && near(packsOp.usd, 20), `cardBySource counts the one kept pack, $20, as the public line does (${JSON.stringify(packsOp)})`);
    const src = sl.salesBySource({ days: 30 });
    const credits = src.allTime.sources.find((x) => x.source === "credits");
    ok(credits.packsSold.sales === 1 && near(credits.packsSold.usd, 20) && credits.spent.sales === 6 && near(credits.spent.usd, 3), `revenue-by-source shows one pack sold, $20, beside the six calls spent (${JSON.stringify({ packsSold: credits.packsSold, spent: credits.spent })})`);
    ok(near(src.allTime.usd, +(9 + 4 + 3 + 0.012).toFixed(4)), `revenue-by-source never adds a pack to its total ($${src.allTime.usd})`);
    ok(/>3<\/strong> card payments \(\$33\.00\) included above/.test(lineOf(page(c))) && !/credits payment/.test(page(c)), "the page reads three card payments, $33.00, and never calls a credits call a payment");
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
    const creditsCalls = [];
    const creditsSeen = { disableByPaymentIntent: (...a) => { creditsCalls.push(["reversed", ...a]); return null; }, disputeClosed: (...a) => { creditsCalls.push(["closed", ...a]); return null; } };
    const stripe = { webhooks: { constructEvent: (body, sig, secret) => { if (sig !== "goodsig" || secret !== "whsec_test") throw new Error("bad signature"); return JSON.parse(body.toString()); } }, subscriptions: { retrieve: async (id) => ({ id, status: "active" }) }, ...stripeInvoices({ in_web1: { amount_paid: 900, payment_intent: "pi_inv1" }, in_web2: { amount_paid: 900, payment_intent: "pi_inv2" } }) };
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    const subs = createStripeSubscriptions({ stripe: chargesAsTold(stripe), baseUrl: "https://agent402.tools", storePath: join(dir, "subs.json"),
      onInvoicePaid: ({ invoiceId, product, amountUsd }) => sl.recordSale({ slug: product || "monitor", priceUsd: amountUsd, rail: "card", network: "stripe", payer: null, tx: invoiceId, wire: "stripe-subscription" }),
      // The hooks server.js wires (src/card-reversal-hooks.js), with a credits store that records the call.
      ...((h) => ({
        onChargeReversed: async (pi, type, reversal) => { reversed.push({ pi, type, reversal }); return h.onChargeReversed(pi, type, reversal); },
        onDisputeClosed: async (pi, o) => { closed.push({ pi, o }); return h.onDisputeClosed(pi, o); },
      }))(createCardReversalHooks({ markCardChargeReversed: sl.markCardChargeReversed, markCardDisputeClosed: sl.markCardDisputeClosed, credits: () => creditsSeen })),
    });
    const send = (ev) => subs.handleWebhook(Buffer.from(JSON.stringify(ev)), "goodsig");
    const c0 = card();
    await send({ id: "evt_i1", type: "invoice.paid", data: { object: { id: "in_web1", subscription: "sub_w", customer: "cus_w", amount_paid: 900 } } });
    await send({ id: "evt_i2", type: "invoice.paid", data: { object: { id: "in_web2", subscription: "sub_w", customer: "cus_w", amount_paid: 900 } } });
    ok(card().allTimeCount === c0.allTimeCount + 2 && near(card().allTimeUsd, c0.allTimeUsd + 18), "two paid invoices are two card payments");
    // The first month's charge is refunded: the charge names only its payment.
    await send({ id: "evt_r1", type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_inv1", amount: 900, amount_refunded: 900, refunded: true } } });
    ok(reversed.length === 1 && reversed[0].reversal.invoiceIds?.includes("in_web1") && !reversed[0].reversal.invoiceIds.includes("in_web2"), `the refund names the invoice its payment paid, and only that one (${JSON.stringify(reversed[0]?.reversal?.invoiceIds)})`);
    ok(card().allTimeCount === c0.allTimeCount + 1 && near(card().allTimeUsd, c0.allTimeUsd + 9), "the refunded month leaves the line; the other stays");
    await send({ id: "evt_d1", type: "charge.dispute.created", data: { object: { id: "dp_1", charge: "ch_2", payment_intent: "pi_inv2", amount: 900 } } });
    ok(card().allTimeCount === c0.allTimeCount, "a disputed month leaves the line");
    await send({ id: "evt_d2", type: "charge.dispute.closed", data: { object: { id: "dp_1", charge: "ch_2", payment_intent: "pi_inv2", status: "won" } } });
    ok(closed.length === 1 && closed[0].o.invoiceIds?.includes("in_web2") && card().allTimeCount === c0.allTimeCount + 1, "a won dispute names the invoice and counts it again");
    {
      // An ad store that does not answer: the event is refused (503), and the next delivery of it is applied, not dropped as a repeat.
      let down = true, calls = 0;
      const ads = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: join(dir, "subs-ads.json"), ...createCardReversalHooks({ markCardChargeReversed: () => 0, markCardDisputeClosed: () => 0, credits: () => null, sellerAds: () => ({ paymentReversed: async () => { calls++; if (down) throw new Error("away"); return true; }, disputeClosed: async () => { calls++; if (down) throw new Error("away"); return true; } }) }) });
      for (const type of ["charge.dispute.created", "charge.dispute.closed"]) {
        down = true; calls = 0;
        const body = Buffer.from(JSON.stringify({ id: `evt_ad_${type}`, type, data: { object: { id: "dp_ad", payment_intent: "pi_ad1", status: "won" } } }));
        let code = 200; try { await ads.handleWebhook(body, "goodsig"); } catch (e) { code = e.statusCode; }
        down = false; const again = await ads.handleWebhook(body, "goodsig");
        ok(code === 503 && again.received && !again.duplicate && calls === 2, `${type}: not acknowledged while the ad store is away, applied when sent again (${code}, ${calls} calls)`);
      }
    }
    {
      const { serverSource } = await import("./lib/server-source.js");
      const srvSrc = serverSource();
      ok(/\.\.\.createCardReversalHooks\(\{ markCardChargeReversed, markCardDisputeClosed, credits: \(\) => _credits, sellerAds: \(\) => sellerAds \}\)/.test(srvSrc) && !/onChargeReversed:\s*async/.test(srvSrc) && !/onDisputeClosed:\s*async/.test(srvSrc), "server.js wires these same hooks into the Stripe webhook, with the ledger's own calls");
    }
    ok(creditsCalls.some((c) => c[0] === "reversed" && c[2] === "refunded") && creditsCalls.some((c) => c[0] === "reversed" && c[2] === "disputed") && creditsCalls.some((c) => c[0] === "closed"), `every reversal reaches the credits store after the ledger (${creditsCalls.map((c) => `${c[0]}:${c[2] ?? ""}`).join(", ")})`);
    // A pack payment is matched by its PaymentIntent directly.
    await send({ id: "evt_r2", type: "charge.refunded", data: { object: { id: "ch_3", payment_intent: "pi_pack", amount: 2000, amount_refunded: 500, refunded: false } } });
    ok(near(card().allTimeUsd, c0.allTimeUsd + 9 - 5) && card().allTimeCount === c0.allTimeCount + 1, "a partial pack refund through the webhook takes off what went back");
  }

  // ---- after the webhook: a partly refunded pack in the operator views ----
  {
    const by = sl.cardSalesBySource({ days: 30 });
    const credits = sl.salesBySource({ days: 30 }).allTime.sources.find((x) => x.source === "credits");
    ok(by.noSource.creditPacks === 1 && near(by.noSource.creditPacksUsd, 15) && credits.packsSold.sales === 1 && near(credits.packsSold.usd, 15), "a partly refunded pack reads its kept dollars in both operator views");
  }

  // ---- the operator backfill of earlier refunds and disputes ----
  {
    const { backfillCardReversals, disputeHolds } = await import("../src/card-reversal-backfill.js");
    // Earlier rows: recorded before any mark existed.
    sl.recordSale({ slug: "domain-audit", priceUsd: 9, rail: "card", network: "stripe", payer: null, tx: "pi_old_refunded", wire: "stripe-checkout" });
    sl.recordSale({ slug: "credits:credits-20", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: "k9", tx: "pi_old_partial", wire: "stripe-checkout" });
    sl.recordSale({ slug: "credits:credits-10", priceUsd: 10, rail: "card-prepaid", network: "stripe", payer: "k8", tx: "pi_old_lost", wire: "stripe-checkout" });
    sl.recordSale({ slug: "domain-monitor", priceUsd: 4, rail: "card", network: "stripe", payer: null, tx: "in_old_won", wire: "stripe-subscription" });
    sl.recordSale({ slug: "domain-audit", priceUsd: 9, rail: "card", network: "stripe", payer: null, tx: "pi_old_clean", wire: "stripe-checkout" });
    sl.recordSale({ slug: "domain-audit", priceUsd: 9, rail: "card", network: "stripe", payer: null, tx: "pi_old_gone", wire: "stripe-checkout" });
    // The stub processor: every other payment read is a clean charge.
    const charges = { pi_old_refunded: { amount: 900, amount_refunded: 900, refunded: true }, pi_old_partial: { amount: 2000, amount_refunded: 800, refunded: false }, pi_old_lost: { amount: 1000, amount_refunded: 0, refunded: false }, pi_inv_won: { amount: 400, amount_refunded: 0, refunded: false } };
    const disputes = { pi_old_lost: [{ status: "lost" }], pi_inv_won: [{ status: "won" }], pi_packdispute: [{ status: "needs_response" }] };
    const calls = [];
    const stub = {
      ...stripeInvoices({
        // Two payments, a tried one that was canceled first.
        in_old_won: { amount_paid: 400, payments: [{ pi: "pi_inv_never", cents: 400, status: "canceled" }, { pi: "pi_inv_won", cents: 300 }, { pi: "pi_inv_part", cents: 100 }] },
        in_sub1: { amount_paid: 400, payment_intent: "pi_for_in_sub1" }, in_web1: { amount_paid: 900, payment_intent: "pi_for_in_web1" }, in_web2: { amount_paid: 900, payment_intent: "pi_for_in_web2" },
      }),
      paymentIntents: { retrieve: async (id, o) => { calls.push("pi"); if (id === "pi_old_gone") throw Object.assign(new Error(`No such payment_intent: '${id}'`), { statusCode: 404 }); ok(o?.expand?.includes("latest_charge"), "the charge is expanded on the read"); return { id, latest_charge: { id: "ch_x", amount: 0, amount_refunded: 0, refunded: false, ...(charges[id] || {}) } }; } },
      disputes: { list: async ({ payment_intent }) => ({ data: disputes[payment_intent] || [] }) },
    };
    ok(disputeHolds("needs_response") && disputeHolds("lost") && disputeHolds("warning_under_review") && !disputeHolds("won") && !disputeHolds("warning_closed"), "an open or lost dispute holds the payment; a won one or a closed inquiry does not");
    const before = card();
    const dry = await backfillCardReversals({ stripe: stub });
    const after = card();
    ok(dry.write === false && after.allTimeCount === before.allTimeCount && near(after.allTimeUsd, before.allTimeUsd), "a dry run writes nothing");
    ok(dry.kinds.reports.refundedFully.rows === 1 && near(dry.kinds.reports.refundedFully.priceUsd, 9) && dry.kinds.packs.refundedPartly.rows === 1 && near(dry.kinds.packs.refundedPartly.refundedUsd, 8) && dry.kinds.packs.disputed.rows === 1 && near(dry.kinds.packs.disputed.priceUsd, 10), `the dry run names what it would mark per kind (${JSON.stringify(dry.kinds)})`);
    ok(dry.kinds.reports.unreadable === 1 && dry.readErrors["404"] === 1, "a payment the processor cannot find is counted unreadable by its status alone");
    // The webhook-marked rows agree with the stub: the invoice refunded earlier
    // reads clean here, so the stub's view of a few is "unchanged" or news; the
    // one disputed pack stays disputed (an open dispute).
    const out = JSON.stringify(dry);
    ok(!/pi_|in_|ch_|k9|k8|@|No such/.test(out), "the summary names no payment, charge, key, email or error text");
    const w = await backfillCardReversals({ stripe: stub, write: true });
    const c1 = card();
    ok(w.write === true && c1.allTimeCount === before.allTimeCount - 2 && near(c1.allTimeUsd, +(before.allTimeUsd - 9 - 8 - 10).toFixed(2)), `--write takes the fully refunded report and the lost pack out and $8 off the partly refunded pack (${before.allTimeCount}/${before.allTimeUsd} -> ${c1.allTimeCount}/${c1.allTimeUsd})`);
    const again = await backfillCardReversals({ stripe: stub, write: true });
    const c2 = card();
    const news = (k) => k.refundedPartly.rows + k.refundedFully.rows + k.disputed.rows + k.disputeCleared.rows;
    ok(Object.values(again.kinds).every((k) => news(k) === 0) && c2.allTimeCount === c1.allTimeCount && near(c2.allTimeUsd, c1.allTimeUsd), "a second run finds nothing to change");
    // A stored dispute the processor reads as won is cleared.
    sl.markCardChargeReversed(["in_old_won"], { disputed: true });
    const c3 = card();
    const fix = await backfillCardReversals({ stripe: stub, write: true });
    ok(fix.kinds.invoices.disputeCleared.rows === 1 && card().allTimeCount === c3.allTimeCount + 1, "a stored dispute the processor reads as won is cleared, and the invoice counts again");
    // An invoice paid by two payments: a dispute on the second is found, a refund of one of them is a part, and a list cut short is unread.
    const { readPaymentReversal } = await import("../src/card-reversal-backfill.js");
    disputes.pi_inv_part = [{ status: "needs_response" }]; charges.pi_inv_won.amount_refunded = 300; charges.pi_inv_won.refunded = true;
    const two = await readPaymentReversal(stub, "in_old_won");
    ok(two?.disputed === true && two.refundedCents === 300 && two.fullyRefunded === false, `an invoice paid by two payments is read from both (${JSON.stringify(two)})`);
    const cut = await readPaymentReversal({ ...stub, invoices: { retrieve: async (id) => ({ id, amount_paid: 400 }) }, invoicePayments: { list: async () => ({ data: [] , has_more: false }) } }, "in_old_won").then(() => "answered", (e) => e.unread);
    ok(cut === "payments_do_not_add_up", "an invoice paid with no payment listed is unread, never clean");
    delete disputes.pi_inv_part; charges.pi_inv_won.amount_refunded = 0; charges.pi_inv_won.refunded = false;
    const by = sl.cardSalesBySource({ days: 30 });
    const packsOp = [by.noSource, ...Object.values(by.sources)].reduce((t, e) => ({ n: t.n + e.creditPacks, usd: t.usd + e.creditPacksUsd }), { n: 0, usd: 0 });
    ok(packsOp.n === card().creditPacks && near(packsOp.usd, 15 + 12), `after the backfill the operator pack figures still agree with the line (${JSON.stringify(packsOp)})`);
    // The command line is refused under CI and without a key, before any read.
    const { spawnSync } = await import("node:child_process");
    const cli = (env) => spawnSync(process.execPath, ["scripts/card-reversal-backfill.js"], { env: { ...process.env, ...env }, encoding: "utf8" });
    const ci = cli({ CI: "true", STRIPE_SECRET_KEY: "sk_test_offline_only" });
    ok(ci.status === 2 && /refused under CI/.test(ci.stderr), "the command line is refused under CI");
    const env = { ...process.env }; delete env.CI; delete env.STRIPE_SECRET_KEY;
    const nokey = spawnSync(process.execPath, ["scripts/card-reversal-backfill.js"], { env, encoding: "utf8" });
    ok(nokey.status === 2 && /STRIPE_SECRET_KEY is not set/.test(nokey.stderr), "the command line is refused without a key");
    void calls;
  }

  // ---- a refund that failed: the sale follows its charge's total as read, down as well as up ----
  {
    const charges = {}, down = { on: false }, refundedOf = (tx) => sl.cardSaleReversalRows().find((r) => r.tx === tx)?.refundedUsd || 0;
    const stripe = { webhooks: { constructEvent: (b) => JSON.parse(b.toString()) }, charges: { retrieve: async (id) => { if (down.on) throw Object.assign(new Error("away"), { statusCode: 503 }); return { id, object: "charge", ...charges[id] }; } }, refunds: { list: async () => ({ data: [], has_more: false }) },
      ...stripeInvoices({ in_fall: { amount_paid: 700, payment_intent: "pi_fall" }, in_two: { amount_paid: 700, payments: [{ pi: "pi_two_a", cents: 300 }, { pi: "pi_two_b", cents: 400 }] } }) };
    const subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: join(dir, "subs-fall.json"), ...createCardReversalHooks({ markCardChargeReversed: sl.markCardChargeReversed, markCardDisputeClosed: sl.markCardDisputeClosed, credits: () => null }) });
    let n = 0;
    const say = (type, object) => subs.handleWebhook(Buffer.from(JSON.stringify({ id: `evt_fall_${++n}`, type, data: { object } })), "s").then(() => 200, (e) => e.statusCode);
    const told = async (ch, pi, amount, back) => { charges[ch] = { amount, amount_refunded: back, refunded: back >= amount }; return say("charge.refunded", { id: ch, payment_intent: pi, ...charges[ch] }); };
    const failed = (ch, pi, back) => { charges[ch] = { ...charges[ch], amount_refunded: back, refunded: false }; return say("refund.failed", { id: `re_${ch}`, status: "failed", charge: ch, payment_intent: pi, metadata: {} }); };
    const line0 = card().allTimeUsd;
    sl.recordSale({ slug: "domain-audit", priceUsd: 9, rail: "card", network: "stripe", payer: null, tx: "pi_fell", wire: "stripe-checkout" });
    for (const id of ["in_fall", "in_two"]) sl.recordSale({ slug: "domain-monitor", priceUsd: 7, rail: "card", network: "stripe", payer: null, tx: id, wire: "stripe-subscription" });
    const quiet = console.error; console.error = () => {}; const at = [];
    await told("ch_fell", "pi_fell", 900, 900); at.push(refundedOf("pi_fell"));
    down.on = true; const away = await failed("ch_fell", "pi_fell", 0); at.push(refundedOf("pi_fell"));
    down.on = false; const back = await failed("ch_fell", "pi_fell", 0); at.push(refundedOf("pi_fell"));
    const late = [];
    await told("ch_part", "pi_fell", 900, 500); late.push(refundedOf("pi_fell")); await failed("ch_part", "pi_fell", 200); late.push(refundedOf("pi_fell"));
    charges.ch_part.amount_refunded = 0; await say("charge.refunded", { id: "ch_part", payment_intent: "pi_fell", amount: 900, amount_refunded: 900, refunded: true }); late.push(refundedOf("pi_fell"));
    const inv = [];
    await told("ch_fall", "pi_fall", 700, 700); inv.push(refundedOf("in_fall")); await failed("ch_fall", "pi_fall", 0); inv.push(refundedOf("in_fall"));
    await told("ch_two_a", "pi_two_a", 300, 200); await told("ch_two_b", "pi_two_b", 400, 100); inv.push(refundedOf("in_two"));
    console.error = quiet;
    ok(at.join() === "9,9,0" && away === 503 && back === 200, `a sale whose refund failed is not refunded; while its charge cannot be read the event is asked for again (${at}; ${away}, ${back})`);
    ok(late.join() === "5,2,0", `the sale keeps what still stands, and an old event's total never comes back (${late})`);
    ok(inv.slice(0, 2).join() === "7,0" && near(card().allTimeUsd, line0 + 9 + 7 + 5), `so does a monitor's invoice (${inv.slice(0, 2)})`);
    ok(inv[2] === 2, `one of an invoice's two payments never lowers what the other marked ($${inv[2]})`);
    for (const [tx, usd] of [["pi_fell", 9], ["in_fall", 7], ["in_two", 7]]) sl.markCardChargeReversed([tx], { refundedUsd: usd, fullyRefunded: true }); // out of the counts below
  }

  // ---- a refund told of while its invoices could not be read, and a credits refund a holder asked for ----
  // The event is read again later; by then the refund may have failed, been made again by hand, or stand in part.
  {
    process.env.STRIPE_WEBHOOK_SECRET ||= "whsec_offline";
    await import("./lib/credits-loose-checks.js");
    const { createCredits } = await import("../src/credits.js");
    const quiet = console.error; console.error = () => {};
    const run = async (name, { fault, later }) => {
      const pi = `pi_${name}`, session = { id: `cs_${name}`, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email: `${name}@b.example` }, metadata: { credits_pack: "credits-20" } };
      let total = 0, status = "pending", meta = {}, made = false, down = null, n = 0;
      const refund = () => ({ id: `re_${name}`, amount: 2000, status, payment_intent: pi, metadata: meta });
      const charge = () => ({ id: `ch_${name}`, payment_intent: pi, amount: 2000, amount_refunded: total, refunded: total >= 2000 });
      const stripe = {
        checkout: { sessions: { retrieve: async () => session } }, charges: { retrieve: async () => charge() },
        paymentIntents: { retrieve: async () => ({ id: pi, latest_charge: { ...charge(), payment_method_details: { type: "card", card: { fingerprint: `f${name}` } } } }) },
        refunds: { create: async (a) => { made = true; meta = a.metadata || {}; total = a.amount; return refund(); }, list: async () => ({ data: [...(made ? [refund()] : []), ...(status === "failed" && total > 0 ? [{ id: `re_hand_${name}`, amount: total, status: "succeeded", metadata: {} }] : [])], has_more: false }), retrieve: async () => refund() },
        invoicePayments: { list: async () => { if (down) throw down; return { data: [], has_more: false }; } }, webhooks: { constructEvent: (b) => JSON.parse(b) },
      };
      const credits = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(dir, name), log: () => {} });
      const subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: join(dir, `${name}.json`), onRefundUpdated: (x) => credits.settleRefund(x), ...createCardReversalHooks({ markCardChargeReversed: async () => {}, markCardDisputeClosed: async () => {}, credits: () => credits }) });
      await subs.ready();
      const send = (type, object) => subs.handleWebhook(JSON.stringify({ id: `evt_${name}${n++}`, type, created: 1, data: { object } }), "x").catch(() => {});
      const key = await credits.claim(session.id); await credits.requestRefund(key.key);
      down = fault; await send("charge.refunded", charge()); const kept = (await subs.listUnread()).length;
      status = "failed"; total = 0; await send("refund.failed", refund());
      const owed = (await credits.refundRequestsOwed()).includes(key.keyId);
      total = later; down = null; await subs.rereadUnread();
      const out = { kept, owed, owedAfter: (await credits.refundRequestsOwed()).includes(key.keyId), left: (await subs.listUnread()).length };
      return { ...out, asked: (await credits.requestRefund(key.key)).status };
    };
    const refused = Object.assign(new Error("no permission"), { statusCode: 403 }), away = Object.assign(new Error("unavailable"), { statusCode: 503 });
    const said = (x) => JSON.stringify(x), open = (x, kept) => x.kept === kept && x.owed && x.owedAfter && x.left === 0 && x.asked === "pending";
    const a = await run("ctl", { fault: null, later: 0 }), b = await run("refused", { fault: refused, later: 0 }), c = await run("away", { fault: away, later: 0 });
    const d = await run("byhand", { fault: refused, later: 2000 }), e = await run("part", { fault: refused, later: 500 });
    console.error = quiet;
    ok(open(a, 0), `control: with every read answered, a refund that failed is owed (${said(a)})`);
    ok(open(b, 1) && open(c, 1), `a refund that failed after its event was kept is still owed when the event is read again (${said(b)} ${said(c)})`);
    ok(d.kept === 1 && d.owed && !d.owedAfter && d.left === 0 && d.asked === "refunded", `one that was made again by hand is recorded by the same reading (${said(d)})`);
    ok(open(e, 1), `one of which only a part went back is not done (${said(e)})`);
  }

  // ---- a refund made by hand, with no request of the holder ----
  // While its charge cannot be read the credit it says went back is not spent; one that fails later is owed; a monitor's
  // sale whose invoices could not be read as its refund failed is read again.
  {
    process.env.STRIPE_WEBHOOK_SECRET ||= "whsec_offline";
    const { createCredits } = await import("../src/credits.js");
    const loud = console.error, hush = () => {}; console.error = hush;
    const check = (c, m) => { console.error = loud; ok(c, m); console.error = hush; };
    const world = async (name) => {
      const pi = `pi_${name}`, session = { id: `cs_${name}`, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email: `${name}@b.example` }, metadata: { credits_pack: "credits-20" } };
      const w = { total: 0, chargeDown: null, hand: [], n: 0, pi };
      const charge = () => ({ id: `ch_${name}`, payment_intent: pi, amount: 2000, amount_refunded: w.total, refunded: w.total >= 2000 });
      const stripe = {
        checkout: { sessions: { retrieve: async () => session } }, charges: { retrieve: async () => { if (w.chargeDown) throw w.chargeDown; return charge(); } },
        paymentIntents: { retrieve: async () => ({ id: pi, latest_charge: { ...charge(), payment_method_details: { type: "card", card: { fingerprint: `f${name}` } } } }) },
        refunds: { create: async () => { throw new Error("no refund is sent here"); }, list: async () => ({ data: w.hand.filter((x) => x.status !== "failed"), has_more: false }), retrieve: async (id) => w.hand.find((x) => x.id === id) },
        invoicePayments: { list: async () => ({ data: [], has_more: false }) }, webhooks: { constructEvent: (b) => JSON.parse(b) },
      };
      w.credits = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(dir, name), log: () => {} });
      w.subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: join(dir, `${name}.json`), onRefundUpdated: (x) => w.credits.settleRefund(x), ...createCardReversalHooks({ markCardChargeReversed: async () => {}, markCardDisputeClosed: async () => {}, credits: () => w.credits }) });
      await w.subs.ready();
      w.send = (type, object) => w.subs.handleWebhook(JSON.stringify({ id: `evt_${name}${w.n++}`, type, created: 1, data: { object } }), "x").then(() => 200, (e) => e.statusCode || 500);
      w.key = await w.credits.claim(session.id);
      w.byHand = (cents) => { w.total += cents; const r = { id: `re_${name}_${w.hand.length}`, amount: cents, status: "succeeded", charge: `ch_${name}`, payment_intent: pi, metadata: {} }; w.hand.push(r); return w.send("charge.refunded", charge()); };
      w.fails = (i) => { if (w.hand[i].status !== "failed") w.total -= w.hand[i].amount; w.hand[i].status = "failed"; return w.send("refund.failed", { ...w.hand[i] }); };
      w.spend = (usd) => Promise.resolve(w.credits.authorize(w.key.key, usd)).then((a) => (a.ok ? Promise.resolve(w.credits.release(a.hash, a.heldMicro, a.holdId)).then(() => "ok") : a.reason));
      w.bal = async () => (await w.credits.balance(w.key.key)).balanceUsd;
      w.owed = async () => (await w.credits.refundRequestsOwed()).includes(w.key.keyId);
      return w;
    };
    const away = Object.assign(new Error("unavailable"), { statusCode: 503 }), refused = Object.assign(new Error("no permission"), { statusCode: 403 });
    // The charge cannot be read: what the event says went back is not spent meanwhile.
    for (const [name, fault] of [["unreadaway", away], ["unreadrefused", refused]]) {
      const w = await world(name);
      w.chargeDown = fault;
      const first = await w.byHand(2000);
      const held = [await w.spend(15), await w.spend(0.01), await w.bal()];
      w.chargeDown = null; await w.subs.rereadUnread();
      check(first !== 200 && held[0] === "frozen" && held[1] === "frozen" && held[2] === 20 && await w.bal() === 0 && (await w.subs.listUnread()).length === 0, `${name}: a pack refunded whole by hand spends nothing while its charge cannot be read, and the reading takes it (${first}; ${held}; ${await w.bal()})`);
    }
    {
      const w = await world("unreadpart");
      w.chargeDown = away; await w.byHand(500);
      const part = [await w.spend(15), await w.spend(15.01), await w.spend(20)];
      w.chargeDown = null; await w.subs.rereadUnread();
      check(part.join() === "ok,frozen,frozen" && await w.bal() === 15 && await w.spend(15) === "ok", `a part said to be refunded is held and the rest spends as before (${part}; ${await w.bal()})`);
    }
    {
      // The event was an old one: its refund had failed, and the charge shows nothing refunded.
      const w = await world("unreadstale");
      w.chargeDown = away; await w.byHand(2000); const meanwhile = await w.spend(1);
      w.total = 0; w.hand[0].status = "failed"; w.chargeDown = null; await w.subs.rereadUnread();
      check(meanwhile === "frozen" && await w.bal() === 20 && await w.spend(20) === "ok" && !(await w.owed()), `a hold for a refund the charge no longer shows ends with the reading, the whole balance back (${meanwhile}; ${await w.bal()})`);
    }
    {
      // Control: a key no refund was told of is never held.
      const w = await world("unreadctl");
      w.chargeDown = away;
      check(await w.spend(20) === "ok" && await w.spend(20.01) === "insufficient", "control: a key no refund was told of spends its whole balance while charges cannot be read");
    }
    // A refund by hand that fails, with no request: owed, in every order of its events.
    {
      const w = await world("handwhole");
      await w.byHand(2000); const gone = [await w.bal(), await w.owed()];
      const said = await w.fails(0);
      check(gone.join() === "0,false" && said === 200 && await w.owed() && (await w.credits.refundsOwedWord(0)) === "owed", `a whole refund by hand that fails is listed owed (${gone}; ${said}; ${await w.owed()})`);
      await w.fails(0);
      check(await w.owed() && await w.bal() === 0, "its failure told twice changes nothing more");
      // Made again by hand: the reading of the charge closes it.
      await w.byHand(2000);
      check(!(await w.owed()) && await w.bal() === 0, `made again by hand, it is owed no longer (${await w.owed()})`);
    }
    {
      const w = await world("handhalf");
      await w.byHand(1000); await w.fails(0);
      check(await w.owed() && await w.bal() === 10 && await w.spend(10) === "ok", `half refunded by hand and failed: the half is owed and the rest still spends (${await w.bal()})`);
    }
    {
      // The failure arrives before the refund's own event: nothing was taken, so nothing is owed.
      const w = await world("handearly");
      w.hand.push({ id: "re_handearly_0", amount: 2000, status: "failed", charge: "ch_handearly", payment_intent: w.pi, metadata: {} });
      await w.send("refund.failed", { ...w.hand[0] });
      await w.send("charge.refunded", { id: "ch_handearly", payment_intent: w.pi, amount: 2000, amount_refunded: 2000, refunded: true });
      check(!(await w.owed()) && await w.bal() === 20 && await w.spend(20) === "ok", `a failure told before the refund itself takes nothing and owes nothing (${await w.bal()})`);
    }
    {
      // Control: a refund by hand that stands is never owed.
      const w = await world("handctl");
      await w.byHand(2000);
      check(!(await w.owed()) && await w.bal() === 0 && await w.spend(1) === "disabled", "control: a refund by hand that stands is not owed, and its key is disabled");
    }
    // A monitor's sale: its invoices could not be read as the refund failed.
    {
      const charges = {}, inv = { down: null }, refundedOf = (tx) => sl.cardSaleReversalRows().find((r) => r.tx === tx)?.refundedUsd || 0;
      const book = stripeInvoices({ in_mon: { amount_paid: 700, payment_intent: "pi_mon" } });
      const stripe = { webhooks: { constructEvent: (b) => JSON.parse(b.toString()) }, charges: { retrieve: async (id) => ({ id, object: "charge", ...charges[id] }) }, refunds: { list: async () => ({ data: [], has_more: false }) },
        invoices: book.invoices, invoicePayments: { list: async (q) => { if (inv.down) throw inv.down; return book.invoicePayments.list(q); } } };
      for (const [name, fault, answer] of [["refused", refused, 200], ["away", away, 503]]) {
        const subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: join(dir, `subs-mon-${name}.json`), ...createCardReversalHooks({ markCardChargeReversed: sl.markCardChargeReversed, markCardDisputeClosed: sl.markCardDisputeClosed, credits: () => null }) });
        let n = 0;
        const say = (type, object) => subs.handleWebhook(Buffer.from(JSON.stringify({ id: `evt_mon_${name}_${++n}`, type, data: { object } })), "s").then(() => 200, (e) => e.statusCode);
        sl.markCardChargeReversed(["in_mon"], { refundedUsd: 0, fullyRefunded: false });
        if (name === "refused") sl.recordSale({ slug: "domain-monitor", priceUsd: 7, rail: "card", network: "stripe", payer: null, tx: "in_mon", wire: "stripe-subscription" });
        charges.ch_mon = { amount: 700, amount_refunded: 700, refunded: true };
        await say("charge.refunded", { id: "ch_mon", payment_intent: "pi_mon", ...charges.ch_mon });
        const marked = refundedOf("in_mon");
        charges.ch_mon = { amount: 700, amount_refunded: 0, refunded: false }; inv.down = fault;
        const told = await say("refund.failed", { id: "re_mon", status: "failed", charge: "ch_mon", payment_intent: "pi_mon", metadata: {} });
        const kept = (await subs.listUnread()).length, between = refundedOf("in_mon");
        inv.down = null;
        if (name === "away") await say("refund.failed", { id: "re_mon", status: "failed", charge: "ch_mon", payment_intent: "pi_mon", metadata: {} });
        await subs.rereadUnread();
        check(marked === 7 && told === answer && between === 7 && (name === "away" || kept === 1) && refundedOf("in_mon") === 0 && (await subs.listUnread()).length === 0,
          `a monitor sale whose invoice read was ${name} as its refund failed is read again, and is refunded no longer (${marked}; ${told}; kept ${kept}; ${between} -> ${refundedOf("in_mon")})`);
      }
      sl.markCardChargeReversed(["in_mon"], { refundedUsd: 7, fullyRefunded: true }); // out of the counts below
    }
    console.error = loud;
  }

  // ---- a requested refund, its older refunds, and refunds by hand: what each remembered id keeps out ----
  {
    process.env.STRIPE_WEBHOOK_SECRET ||= "whsec_offline";
    const { createCredits, hashKey } = await import("../src/credits.js");
    const { readFileSync } = await import("node:fs");
    const quiet = console.error; console.error = () => {};
    const world = async (name) => {
      const pi = `pi_${name}`, session = { id: `cs_${name}`, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email: `${name}@b.example` }, metadata: { credits_pack: "credits-20" } };
      const w = { pi, made: [], creates: 0, next: "pending", lose: false, t: Date.parse("2027-01-04T12:00:00Z"), keys: new Map() };
      const standing = () => w.made.filter((r) => !["failed", "canceled"].includes(r.status));
      const charge = () => ({ id: `ch_${name}`, payment_intent: pi, amount: 2000, amount_refunded: standing().reduce((n, r) => n + r.amount, 0), payment_method_details: { type: "card", card: { fingerprint: `f${name}` } } });
      const stripe = {
        checkout: { sessions: { retrieve: async () => session } }, charges: { retrieve: async () => charge() },
        paymentIntents: { retrieve: async () => ({ id: pi, latest_charge: charge() }) },
        refunds: {
          create: async (a, o) => {
            w.creates++;
            // Under a key already used, the first answer is given again as it was then.
            if (w.keys.has(o.idempotencyKey)) return structuredClone(w.keys.get(o.idempotencyKey));
            const r = { id: `re_${name}_${w.made.length + 1}`, amount: a.amount, status: w.next, payment_intent: pi, metadata: a.metadata || {}, created: Math.floor(w.t / 1000) + w.made.length };
            w.made.push(r); w.keys.set(o.idempotencyKey, structuredClone(r));
            if (w.lose) { w.lose = false; throw Object.assign(new Error("connection lost"), { type: "StripeConnectionError" }); }
            return structuredClone(r);
          },
          list: async () => ({ data: structuredClone(w.made), has_more: false }), retrieve: async (id) => structuredClone(w.made.find((r) => r.id === id)),
        },
      };
      w.cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(dir, `undo-${name}`), log: () => {}, now: () => w.t });
      w.key = await w.cr.claim(session.id);
      w.part = () => JSON.parse(readFileSync(join(dir, `undo-${name}`, `k_${hashKey(w.key.key)}.json`), "utf8")).refundRequest?.parts?.[0];
      w.event = (id, status, ours = true) => w.cr.settleRefund({ id, status, payment_intent: pi, metadata: ours ? { credits_refund_request: w.key.keyId } : {} });
      w.owed = async () => (await w.cr.refundRequestsOwed()).includes(w.key.keyId);
      w.shown = (cents, refunds) => w.cr.disableByPaymentIntent(pi, "refunded", { amountRefundedCents: cents, fullyRefunded: cents >= 2000, refunds });
      return w;
    };
    const HOUR = 3_600_000, row = (id, amount, created, status = "succeeded") => ({ id, amount, status, created, request: null });
    {
      // The failure of an older refund, told after a newer one was sent, is only remembered.
      const w = await world("older");
      w.next = "failed"; await w.cr.requestRefund(w.key.key);
      w.next = "pending"; w.t += 2 * HOUR; await w.cr.requestRefund(w.key.key);
      const newer = w.part().refundId, said = await w.event("re_older_0", "failed"), after = w.part();
      ok(newer === "re_older_2" && said === null && after.state === "pending" && after.refundId === newer && after.failedIds.join() === "re_older_1,re_older_0" && !(await w.owed()),
        `an older refund's failure told late is remembered and leaves the newer refund waiting (${after.state} ${after.refundId} ${after.failedIds})`);
      w.made[1].status = "succeeded";
      ok(await w.event(newer, "succeeded") === w.key.keyId && w.part().state === "done", "and the newer refund then settles the request");
      // Control: the failure of the refund the part waits on does fail it.
      const c = await world("current");
      await c.cr.requestRefund(c.key.key); const waits = c.part().refundId; c.made[0].status = "failed";
      ok(await c.event(waits, "failed") === c.key.keyId && c.part().state === "failed" && c.part().refundId === null && await c.owed(), "control: the failure of the refund a part waits on makes it owed");
    }
    {
      // A refund the part knows to have failed is never counted as standing, in whatever reading it still shows.
      const w = await world("gone");
      w.next = "failed"; await w.cr.requestRefund(w.key.key);
      const gone = w.part().failedIds[0];
      await w.shown(2000, [row(gone, 2000, 5)]);
      ok(w.part().state === "failed" && await w.owed(), `a reading that still lists a refund known to have failed settles nothing (${w.part().state})`);
      // Control: the same reading of a refund that stands, made by hand, settles it.
      await w.shown(2000, [row(gone, 2000, 5), row("re_hand_ok", 2000, 6)]);
      ok(w.part().state === "done" && w.part().handIds.join() === "re_hand_ok" && !(await w.owed()), `control: a refund by hand that stands settles the part, and is the one remembered (${w.part().handIds})`);
    }
    {
      // Of the refunds by hand that stand, the newest that come to the part are the ones that settled it.
      const w = await world("newest");
      w.next = "failed"; await w.cr.requestRefund(w.key.key);
      await w.shown(2000, [row("re_h_old", 500, 10), row("re_h_new", 2000, 20), row("re_h_mid", 300, 15)]);
      const p = w.part();
      ok(p.state === "done" && p.handIds.join() === "re_h_new", `the newest refunds that come to the part settled it, whatever order they were listed in (${p.handIds})`);
      // So the failure of an older one changes nothing, and the failure of that one makes it owed again.
      const older = await w.event("re_h_old", "failed", false), stillDone = w.part().state;
      const that = await w.event("re_h_new", "failed", false);
      ok(older === null && stillDone === "done" && that === w.key.keyId && w.part().state === "failed" && await w.owed(), `an older one failing changes nothing; the one that settled it failing makes it owed again (${stillDone} -> ${w.part().state})`);
    }
    {
      // A refund by hand that fails while the part is open is remembered, so an older reading cannot count it.
      const w = await world("handopen");
      w.next = "failed"; await w.cr.requestRefund(w.key.key);
      const noted = await w.event("re_h_fell", "failed", false), kept = w.part().handFailed;
      await w.shown(2000, [row("re_h_fell", 2000, 30)]);
      ok(noted === null && kept.join() === "re_h_fell" && w.part().state === "failed" && await w.owed(), `a refund by hand that failed is remembered on the open part, and an older reading that still lists it settles nothing (${kept}; ${w.part().state})`);
      ok(await w.event("re_h_fell", "failed", false) === null && w.part().handFailed.length === 1, "told twice, it is remembered once");
    }
    {
      // A request repeated under its key is answered as its first try was: the refund is read as it stands now.
      const w = await world("replay");
      w.next = "succeeded"; w.lose = true;
      const first = await w.cr.requestRefund(w.key.key), afterFirst = w.part();
      w.made[0].status = "failed"; w.t += 2 * HOUR;
      const again = await w.cr.requestRefund(w.key.key), p = w.part();
      ok(afterFirst.state !== "done" && w.creates === 2 && w.made.length === 1 && p.state === "failed" && again.status !== "refunded" && await w.owed(),
        `a repeated request whose first answer said succeeded is read again: the refund failed since, and the part is owed, not done (${first.status}, ${again.status}, ${p.state})`);
      // Control: the same repeat of a refund that still stands is done, and nothing is sent twice.
      const c = await world("replayok");
      c.next = "succeeded"; c.lose = true; await c.cr.requestRefund(c.key.key);
      c.t += 2 * HOUR; const done = await c.cr.requestRefund(c.key.key);
      ok(done.status === "refunded" && c.made.length === 1 && c.part().state === "done", `control: a repeat of a refund that stands is done, with one refund made (${done.status}, ${c.made.length})`);
    }
    console.error = quiet;
  }

  // ---- refunds across a restart: a server that dies between deciding a refund and learning its outcome ----
  {
    process.env.STRIPE_WEBHOOK_SECRET ||= "whsec_offline";
    const { createCredits } = await import("../src/credits.js");
    const quiet = console.error; console.error = (...x) => { if (/^FAIL/.test(String(x[0]))) quiet(...x); };
    const MIN = 60_000, never = new Promise(() => {});
    // One payment, one store folder, and a Stripe whose refund call can be the server's last act.
    const world = (name, meta) => {
      const pi = `pi_${name}`, session = { id: `cs_${name}`, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email: `${name}@b.example` }, metadata: { credits_pack: "credits-20", ...meta } };
      const w = { pi, session, made: [], sent: [], dies: null, t: Date.parse("2027-02-01T12:00:00Z"), keys: new Map(), dir: join(dir, `restart-${name}`) };
      const back = () => w.made.filter((r) => r.status === "succeeded").reduce((n, r) => n + r.amount, 0);
      w.back = back;
      const charge = () => ({ id: `ch_${name}`, payment_intent: pi, amount: 2000, amount_refunded: back(), payment_method_details: { type: "card", card: { fingerprint: `f${name}` } } });
      w.stripe = {
        checkout: { sessions: { retrieve: async () => session } }, charges: { retrieve: async () => charge() },
        paymentIntents: { retrieve: async () => ({ id: pi, latest_charge: charge() }) },
        refunds: {
          create: async (a, o = {}) => {
            w.sent.push(o.idempotencyKey || null);
            if (w.dies === "before") return never; // the request never left
            if (o.idempotencyKey && w.keys.has(o.idempotencyKey)) return structuredClone(w.keys.get(o.idempotencyKey));
            const amount = a.amount ?? 2000 - back();
            if (amount <= 0 || back() + amount > 2000) throw Object.assign(new Error("charge_already_refunded"), { statusCode: 400, type: "StripeInvalidRequestError", code: "charge_already_refunded" });
            const r = { id: `re_${name}_${w.made.length + 1}`, amount, status: "succeeded", payment_intent: pi, metadata: a.metadata || {}, created: Math.floor(w.t / 1000) };
            w.made.push(r); if (o.idempotencyKey) w.keys.set(o.idempotencyKey, structuredClone(r));
            return w.dies === "after" ? never : structuredClone(r); // made at the processor; the answer never read
          },
          list: async () => ({ data: structuredClone(w.made), has_more: false }), retrieve: async (id) => structuredClone(w.made.find((r) => r.id === id)),
        },
      };
      // A server on this store: each call is a new process on the same folder.
      w.boot = () => createCredits({ stripe: w.stripe, baseUrl: "https://agent402.tools", storeDir: w.dir, log: () => {}, now: () => w.t });
      // Run `work` on a server that dies inside it: the call never returns, and nothing after it is written.
      w.dying = async (when, work) => { w.dies = when; const n = w.sent.length; void Promise.resolve().then(work).catch(() => {}); await waitUntil(() => w.sent.length !== n, { deadlineMs: 20_000, stepMs: 5 }).catch(() => {}); w.dies = null; return w.sent.length === n + 1; };
      return w;
    };
    // (1) A purchase refused at its claim is refunded by the server itself (a top-up naming a balance that is not there).
    for (const when of ["after", "before"]) {
      const w = world(`refusal_${when}`, { credits_topup: "ck_nobody", credits_account: "nobody@b.example" });
      const first = w.boot(), died = await w.dying(when, () => first.claim(w.session.id));
      const next = w.boot(), listedAtOnce = (await next.refusalsToRefund()).includes(w.session.id);
      const again = await next.claim(w.session.id), sentAfter = w.sent.length;
      w.t += 6 * MIN;
      const listed = (await next.refusalsToRefund()).includes(w.session.id);
      ok(died && sentAfter === 1 && !listedAtOnce && listed && !("key" in again && again.key),
        `a refused purchase, server dead ${when} its refund left: the next server sends nothing by itself, issues no key, and lists it owed after five minutes (${again.status}; ${sentAfter} sent)`);
      // A card payment's refusal is not sent again by the server: a person reads the payment, refunds it by hand if it
      // shows none, and marks the row. The approval route sends only a stablecoin payment's refund.
      const approve = await next.approveRefusalRefund(w.session.id), sentByServer = w.sent.length;
      if (w.back() === 0) w.made.push({ id: "re_by_hand", amount: 2000, status: "succeeded", payment_intent: w.pi, metadata: {}, created: Math.floor(w.t / 1000) });
      await next.markRefusalRefunded(w.session.id);
      ok(approve.status === "not_stablecoin" && sentByServer === 1 && w.back() === 2000 && w.made.length === 1 && !(await next.refusalsToRefund()).includes(w.session.id) && !(await w.boot().refusalsToRefund()).includes(w.session.id),
        `it waits for a person, who ${when === "after" ? "finds the refund already on the payment" : "refunds it by hand"} and marks it: the payment went back exactly once, and no server sent a second (${w.back() / 100}; ${w.made.length} refund; ${sentByServer} sent)`);
    }
    // (2) A refund the holder asked for (the wind-down sends the same parts through the same step).
    for (const when of ["after", "before"]) {
      const w = world(`asked_${when}`, {});
      const first = w.boot(), key = await first.claim(w.session.id);
      const died = await w.dying(when, () => first.requestRefund(key.key));
      const next = w.boot();
      w.t += 6 * MIN;
      const listed = (await next.refundRequestsOwed()).includes(key.keyId), spend = await next.authorize(key.key, 1000);
      const soon = await next.requestRefund(key.key), sentSoon = w.sent.length;
      // Asked again: a refund found on the payment is recorded and nothing is sent; with none there, the same
      // request goes again under the same key, which the processor answers with its first try if it made one.
      ok(died && listed && spend.ok !== true && soon.status === "refunded" && w.back() === 2000 && w.made.length === 1 && (when === "after" ? sentSoon === 1 : sentSoon === 2 && w.sent[0] !== null && w.sent[1] === w.sent[0]),
        `a requested refund, server dead ${when} its send left: the next server lists it owed and keeps the balance closed; asked again, ${when === "after" ? "it finds the refund on the payment and sends nothing" : "the same request goes under the same key"} (${soon.status}; ${sentSoon} sent; ${w.made.length} refund)`);
      w.t += 2 * 60 * MIN;
      const later = await next.requestRefund(key.key), other = await w.boot().requestRefund(key.key);
      ok(later.status === "refunded" && other.status === "refunded" && w.back() === 2000 && w.made.length === 1 && w.sent.length === sentSoon && !(await next.refundRequestsOwed()).includes(key.keyId),
        `and it stays done on every server after: the balance went back exactly once (${w.back() / 100}; ${w.made.length} refund; ${w.sent.length} sent)`);
    }
    console.error = quiet;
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
