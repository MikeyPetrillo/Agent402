// A holder's unfinished refund request on a charge a dispute holds is never
// sent again (src/credits.js requestRefundOf, windDownClass): a card refund on
// top of a chargeback would pay the purchase twice, and /terms "If the
// service stops" skips a balance disabled for a dispute.
//   - control: an undisputed request whose send failed is classed pending and
//     the wind-down pass sends it again for its whole amount;
//   - an open dispute: classed skipped, the pass and the holder send nothing;
//   - a dispute lost in full: nothing is sent, the request closes with
//     nothing sent;
//   - a dispute lost for part of the charge: the resend is clamped to what
//     the charge has left, under an idempotency key of its own.
// Offline, file backend, a Stripe stub whose refund create fails on demand.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "credits-winddown-dispute-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const sessions = {}, charges = {}, creates = [];
let refuseSends = false;
const paid = (id, pi, email) => {
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email }, metadata: { credits_pack: "credits-20" } };
  charges[pi] = { amount: CREDIT_PACKS["credits-20"].cents, amount_refunded: 0 };
};
const stripe = {
  checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
  refunds: {
    create: async (a, opts = {}) => {
      if (refuseSends) throw new Error("network");
      creates.push({ pi: a.payment_intent, amount: a.amount, idem: opts.idempotencyKey });
      charges[a.payment_intent].amount_refunded += a.amount;
      return { id: `re_${creates.length}`, amount: a.amount, status: "succeeded", payment_intent: a.payment_intent, metadata: a.metadata || {} };
    },
    retrieve: async () => { throw new Error("not used"); },
    list: async ({ payment_intent }) => ({ data: creates.filter((c) => c.pi === payment_intent).map((c, i) => ({ id: `re_l${i}`, amount: c.amount, status: "succeeded" })) }),
  },
};
const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {} });
const classOf = async (keyId) => (await cr.windDownPlan()).find((k) => k.keyId === keyId) || null;
const sentFor = (pi) => creates.filter((c) => c.pi === pi);

// A key whose holder asked for a refund that failed to send.
async function failedRequest(n) {
  paid(`cs_${n}`, `pi_${n}`, `${n}@buyer.example`);
  const k = await cr.claim(`cs_${n}`);
  refuseSends = true;
  const r = await cr.requestRefund(k.key);
  refuseSends = false;
  return { ...k, first: r, pi: `pi_${n}` };
}

// ---- control: no dispute ----------------------------------------------------
const C = await failedRequest("ctl");
ok(C.first.status === "pending" && sentFor(C.pi).length === 0, `control: the holder's request failed to send (${C.first.status})`);
ok((await classOf(C.keyId))?.cls === "pending", `control: an undisputed unfinished request is classed pending (${(await classOf(C.keyId))?.cls})`);
const cr1 = await cr.windDownRefund(C.keyId);
ok(cr1.status === "refunded" && sentFor(C.pi).length === 1 && sentFor(C.pi)[0].amount === 2000, `control: the pass sends it again for the whole amount (${cr1.status}, ${sentFor(C.pi).map((x) => x.amount).join(",")})`);

// ---- an open dispute ----------------------------------------------------------
const O = await failedRequest("open");
await cr.disableByPaymentIntent(O.pi, "disputed", { disputeId: "dp_open" });
const oc = await classOf(O.keyId);
ok(oc?.cls === "skipped", `an open dispute on a pending request is classed skipped, not pending (${oc?.cls})`);
const o1 = await cr.windDownRefund(O.keyId);
ok(o1.status === "skipped" && sentFor(O.pi).length === 0, `the pass sends nothing on a charge under an open dispute (${o1.status}, ${sentFor(O.pi).length} sent)`);
const o2 = await cr.requestRefund(O.key);
ok(o2.status === "disputed" && sentFor(O.pi).length === 0, `the holder asking again sends nothing while the dispute is open (${o2.status})`);

// ---- a dispute lost in full ------------------------------------------------
const L = await failedRequest("lost");
await cr.disableByPaymentIntent(L.pi, "disputed", { disputeId: "dp_lost" });
await cr.disputeLostByPaymentIntent(L.pi, { amountCents: 2000 });
const lc = await classOf(L.keyId);
ok(lc?.cls !== "pending" && lc?.cls !== "refund", `a request whose charge was lost in full is not listed for the pass (${lc?.cls})`);
const l1 = await cr.windDownRefund(L.keyId);
ok(sentFor(L.pi).length === 0 && l1.status !== "refunded", `the pass refunds nothing the chargeback already returned (${l1.status}, ${sentFor(L.pi).length} sent)`);
const l2 = await cr.requestRefund(L.key);
ok(sentFor(L.pi).length === 0, `the holder asking again sends nothing either (${l2.status})`);

// ---- a dispute lost for part of the charge --------------------------------
const P = await failedRequest("part");
await cr.disableByPaymentIntent(P.pi, "disputed", { disputeId: "dp_part" });
await cr.disputeClosed(P.pi, { status: "lost", amountCents: 500 });
const pc = await classOf(P.keyId);
ok(pc?.cls === "pending" && pc?.cents === 1500, `a partly lost charge is pending for what it has left (${pc?.cls}, ${pc?.cents} cents)`);
const p1 = await cr.windDownRefund(P.keyId);
const ps = sentFor(P.pi);
ok(ps.length === 1 && ps[0].amount === 1500, `the resend is clamped to what the charge has left after the lost share (${p1.status}, ${ps.map((x) => x.amount).join(",")})`);
ok(ps.length === 1 && /-c1500$/.test(ps[0].idem || ""), "the clamped amount goes under an idempotency key of its own");
const p2 = await cr.windDownRefund(P.keyId);
ok(sentFor(P.pi).length === 1 && p2.status === "refunded", `a second pass sends nothing more (${p2.status})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
