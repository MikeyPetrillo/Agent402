// A credits refund a holder asked for, against Stripe telling of it in any
// order (src/stripe-subscriptions.js reversed, src/credits.js settleByRefunds).
// A small Stripe holds one payment and its refunds: ours, and ones a person
// makes by hand, whole or in parts, any of which can wait, succeed, or fail,
// also after it succeeded. Its events carry the day they were written, are
// delivered late, out of order, again until they are acknowledged, and once
// more long after; its reads and our own store of kept events go away and come
// back. For every seed:
//   - the request is recorded as refunded only while Stripe holds the refunds
//     that make it so;
//   - no refund we send takes the payment past what the request owes;
//   - once everything answers again, each event is acknowledged, none is still
//     kept, and the request ends refunded, for its amount and no more.
// Offline, file backend.
//
//   node scripts/test-refund-event-orders.js [runs] [first seed]
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

void looseCreditsChecks;
process.env.STRIPE_WEBHOOK_SECRET = "whsec_offline";
const { createCredits, hashKey } = await import("../src/credits.js");
const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
const { createCardReversalHooks } = await import("../src/card-reversal-hooks.js");

const RUNS = Number(process.argv[2]) || 400, FIRST = Number(process.argv[3]) || 1, PAID = 2000;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "refund-orders-"));
const random = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const seen = { failedAfter: 0, handFailedAfterDone: 0, lateTotal: 0, byHand: 0, parts: 0, inside: 0, lost: 0, store: 0, resent: 0, unread: 0, kept: 0, asked: 0 };

async function run(seed) {
  const rnd = random(seed), chance = (p) => rnd() < p, pick = (a) => a[Math.floor(rnd() * a.length)];
  const pi = `pi_${seed}`, ch = `ch_${seed}`, path = join(DIR, `s${seed}.json`), kept = `${path}.unread.json`, steps = [], wrong = [];
  const refunds = [], byKey = new Map(), queue = [], acked = [], down = { charge: 0, invoices: 0, list: 0, refund: 0, intent: 0 };
  let n = 0, storeAway = false, healed = false, loseNext = false, credits = null, key = null;
  const standing = () => refunds.filter((r) => r.status !== "failed").reduce((a, r) => a + r.amount, 0);
  const charge = () => ({ id: ch, object: "charge", payment_intent: pi, amount: PAID, amount_refunded: standing(), refunded: standing() >= PAID, payment_method_details: { type: "card", card: { fingerprint: `f${seed}` } } });
  const tell = (type, object) => queue.push({ id: `evt_${seed}_${++n}`, type, object: structuredClone(object) });
  const part = () => { const rr = JSON.parse(readFileSync(join(DIR, String(seed), `k_${hashKey(key.key)}.json`), "utf8")).refundRequest; return rr ? { state: rr.state, ...rr.parts[0] } : null; };
  const read = (what, answer) => async (...a) => { if (down[what]) { seen.unread++; throw Object.assign(new Error("away"), { statusCode: down[what] }); } return structuredClone(await answer(...a)); };
  const make = (amount, metadata, status) => { const r = { id: `re_${seed}_${refunds.length + 1}`, object: "refund", amount, status, created: 1000 + refunds.length, payment_intent: pi, charge: ch, metadata }; refunds.unshift(r); tell("charge.refunded", charge()); if (status === "succeeded") tell("refund.updated", r); return r; };
  const becomes = (r, status) => { if (r.status === "succeeded" && status === "failed") { seen.failedAfter++; if (!r.metadata.credits_refund_request && part()?.state === "done") seen.handFailedAfterDone++; } r.status = status; tell(status === "failed" ? pick(["refund.failed", "charge.refund.updated"]) : "refund.updated", r); };
  const stripe = {
    checkout: { sessions: { retrieve: async () => ({ id: `cs_${seed}`, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email: `b${seed}@b.example` }, metadata: { credits_pack: "credits-20" } }) } },
    paymentIntents: { retrieve: read("intent", async () => ({ id: pi, latest_charge: charge() })) },
    charges: { retrieve: read("charge", async (id) => { if (id !== ch) throw Object.assign(new Error("none"), { statusCode: 404 }); return charge(); }) },
    invoicePayments: { list: read("invoices", async () => ({ object: "list", data: [], has_more: false })) },
    refunds: {
      list: read("list", async () => ({ object: "list", data: refunds, has_more: false })),
      retrieve: read("refund", async (id) => refunds.find((r) => r.id === id)),
      create: async (a, { idempotencyKey: k }) => {
        if (byKey.has(k)) return structuredClone(byKey.get(k));
        if (standing() + a.amount > PAID) throw Object.assign(new Error("more than the payment has left"), { statusCode: 400, type: "StripeInvalidRequestError" });
        const p = part(); if (standing() + a.amount > p.targetCents) wrong.push(`a refund of ${a.amount} beside ${standing()} for a target of ${p.targetCents}`);
        const r = make(a.amount, a.metadata, pick(["pending", "pending", "succeeded"]));
        byKey.set(k, structuredClone(r));
        if (chance(0.3)) { seen.inside++; await deliver(queue.length - 1); } // told of before the send is answered
        if (loseNext) { loseNext = false; seen.lost++; throw Object.assign(new Error("socket hang up"), { type: "StripeConnectionError" }); }
        return byKey.get(k);
      },
    },
    webhooks: { constructEvent: (b) => JSON.parse(b) },
  };
  credits = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, String(seed)), log: () => {} });
  const subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: path, onRefundUpdated: (r) => credits.settleRefund(r), ...createCardReversalHooks({ markCardChargeReversed: async () => {}, markCardDisputeClosed: async () => {}, credits: () => credits }) });
  await subs.ready();
  // The store of kept events away: its file cannot be read or written.
  const store = (away) => {
    if (away === storeAway) return;
    storeAway = away; if (away) seen.store++;
    if (away) { if (existsSync(kept)) renameSync(kept, `${kept}.aside`); mkdirSync(kept); }
    else { rmdirSync(kept); if (existsSync(`${kept}.aside`)) renameSync(`${kept}.aside`, kept); }
  };
  // Recorded as refunded: only while Stripe holds refunds that reach the target.
  const watched = async (what, act) => {
    const before = key ? part()?.state : null; await act();
    const p = key ? part() : null; steps.push(`${what}: ${p?.state || "-"}/${standing()}`);
    if (p?.state === "done" && before !== "done" && standing() < p.targetCents) wrong.push(`recorded as refunded with ${standing()} of ${p.targetCents} at Stripe`);
  };
  async function deliver(i) {
    const e = queue[i]; if (!e) return;
    queue.splice(i, 1);
    if (e.type === "charge.refunded" && e.object.amount_refunded > standing()) seen.lateTotal++; // told of a refund that has failed since
    const code = await subs.handleWebhook(JSON.stringify({ id: e.id, type: e.type, created: 1, data: { object: e.object } }), "x").then(() => 200, (x) => x.statusCode);
    if (code === 200) acked.push(e); else queue.push(e);
  }
  key = await credits.claim(`cs_${seed}`);
  if (chance(0.4)) { await credits.charge(hashKey(key.key), pick([5, 12]), "whois"); }
  if (chance(0.2)) { make(300, {}, "succeeded"); if (chance(0.7)) while (queue.length) await deliver(0); } // an older refund of part of the payment
  const older = refunds.length ? refunds[0] : null;
  const ask = () => { seen.asked++; return credits.requestRefund(key.key); };
  await watched("ask", ask);
  const acts = {
    ask: () => watched("ask", async () => { loseNext = !healed && chance(0.3); await ask(); loseNext = false; }),
    deliver: () => watched("deliver", () => deliver(Math.floor(rnd() * queue.length))),
    // One acknowledged long ago, sent again when its id is no longer remembered.
    resend: () => watched("resend", async () => { if (!acked.length) return; seen.resent++; queue.push({ ...pick(acked), id: `evt_${seed}_${++n}` }); await deliver(queue.length - 1); }),
    reread: () => watched("reread", () => subs.rereadUnread()),
    settle: () => watched("settle", async () => { const r = refunds.find((x) => x.status === "pending"); if (r) becomes(r, chance(0.5) ? "failed" : "succeeded"); }),
    turn: () => watched("turn", async () => { const r = refunds.find((x) => x.status === "succeeded" && x !== older); if (r && chance(0.5)) becomes(r, "failed"); }),
    hand: () => watched("hand", async () => {
      const p = part(), room = Math.min(p.targetCents, PAID) - standing(); if (p.state === "done" || room <= 0) return;
      seen.byHand++; const some = chance(0.4) ? Math.ceil(room / 2) : room; if (some < room) seen.parts++;
      make(some, {}, pick(["pending", "succeeded"]));
    }),
    reads: () => watched("reads", async () => { const k = pick(Object.keys(down)); down[k] = down[k] ? 0 : pick([503, 503, 403, 500]); }),
    store: () => watched("store", async () => store(!storeAway)),
  };
  for (let i = 0; i < 40; i++) await acts[pick(["ask", "deliver", "deliver", "deliver", "deliver", "resend", "reread", "settle", "settle", "turn", "hand", "reads", "reads", "store"])]();
  seen.kept += storeAway ? 0 : (await subs.listUnread()).length;
  // Everything answers again, and no refund fails any more.
  healed = true; store(false); for (const k of Object.keys(down)) down[k] = 0;
  const drain = async () => {
    for (const r of refunds) if (r.status === "pending") becomes(r, "succeeded");
    for (let i = 0; i < 200 && queue.length; i++) await watched("deliver", () => deliver(Math.floor(rnd() * queue.length)));
    await watched("reread", () => subs.rereadUnread());
  };
  await drain();
  const target = part().targetCents;
  if (part().state === "done" && standing() < target) wrong.push(`still recorded as refunded with ${standing()} of ${target} at Stripe`);
  if (part().state !== "done" && standing() >= target) wrong.push(`${standing()} of ${target} is back and the request reads ${part().state}`);
  for (let i = 0; i < 3 && part().state !== "done"; i++) { await acts.ask(); await drain(); }
  if (part().state !== "done") { // part of it went back by hand: a person sends the rest
    if (part().why !== "part_returned_by_hand") wrong.push(`left ${part().state} (${part().why || "no reason"}) with ${standing()} of ${target}`);
    if (!(await credits.refundRequestsOwed()).includes(key.keyId)) wrong.push("left for a person and not on the owed list");
    make(target - standing(), {}, "succeeded"); await drain();
  }
  if (part().state !== "done" || standing() !== target) wrong.push(`ends ${part().state} with ${standing()} of ${target}`);
  if (queue.length || (await subs.listUnread()).length) wrong.push(`${queue.length} events never acknowledged, ${(await subs.listUnread()).length} still kept`);
  if ((await credits.requestRefund(key.key)).status !== "refunded" || standing() !== target) wrong.push("asking once more is not answered refunded, or sends again");
  return { wrong, steps };
}

const quiet = console.error; console.error = () => {};
const bad = [];
for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
  let r; try { r = await run(seed); } catch (e) { r = { wrong: [String(e?.stack || e).slice(0, 400)], steps: [] }; }
  if (r.wrong.length) bad.push({ seed, ...r });
}
console.error = quiet;
rmSync(DIR, { recursive: true, force: true });
ok(bad.length === 0, `${RUNS} orders of a refund's events: refunded only when Stripe shows it, never sent twice, never left open (${bad.length} wrong${bad.length ? `; seed ${bad[0].seed}: ${bad[0].wrong.join("; ")}; ${bad[0].steps.join(", ")}` : ""})`);
if (process.env.ORDERS_ALL) for (const b of bad) console.log(b.seed, b.wrong.join("; "));
ok(RUNS < 100 || Object.values(seen).every((x) => x > 0), `every kind of order was met (${JSON.stringify(seen)})`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
