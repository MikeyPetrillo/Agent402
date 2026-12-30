// Two prepaid balances combined into one (src/credits.js combineBalances): the
// cases both stores must pass. scripts/test-credits-combine.js runs them on
// the file store, scripts/test-credits-combine-pg.js on a real Postgres.
// `open(hooks)` answers a new credits store over the same data (a second
// container or the process after a restart); `clock.at` is its time.
import { rescreenWalletFundedKeys } from "../../src/credits-purchase-screen.js";
export const EMAIL = "buyer@example.com";

/** A Stripe with paid sessions, their charges and the refunds made on them. */
export function stripeStub(PACKS) {
  const sessions = {}, charges = {}, refunds = {}, byIdem = {};
  let seq = 0;
  const paid = (id, pack, { email = EMAIL, meta = {}, total = null, card = null, billing = { country: "US", state: "CA", postal_code: "94016" } } = {}) => {
    const pi = `pi_${id.slice(3)}`, cents = total ?? PACKS[pack].cents;
    sessions[id] = { id, mode: "payment", payment_status: "paid", amount_total: cents, payment_intent: pi, customer_details: { email, address: billing }, metadata: { credits_pack: pack, ...meta } };
    charges[pi] = { amount: cents, amount_refunded: 0, card: card || `fp_${pi}` };
    return pi;
  };
  const stripe = {
    checkout: { sessions: { create: async () => ({ id: "cs_made", url: "https://checkout.stripe.com/c/cs_made" }), retrieve: async (id) => { if (!sessions[id]) throw Object.assign(new Error("no such session"), { statusCode: 404 }); return sessions[id]; } } },
    paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded, payment_method_details: { card: { fingerprint: c.card, country: "US" } } } : null }; } },
    refunds: {
      create: async (a, o = {}) => {
        if (o.idempotencyKey && byIdem[o.idempotencyKey]) return { ...refunds[byIdem[o.idempotencyKey]] };
        const c = charges[a.payment_intent], amount = a.amount ?? c.amount - c.amount_refunded;
        if (c.amount_refunded + amount > c.amount) throw new Error("amount exceeds charge");
        const r = { id: `re_${++seq}`, amount, status: "succeeded", payment_intent: a.payment_intent, metadata: a.metadata || {} };
        refunds[r.id] = r; if (o.idempotencyKey) byIdem[o.idempotencyKey] = r.id;
        c.amount_refunded += amount;
        return { ...r };
      },
      retrieve: async (id) => ({ ...refunds[id] }),
      list: async ({ payment_intent }) => ({ data: Object.values(refunds).filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })) }),
    },
  };
  return { stripe, paid, charges, refunds, sessions };
}

export async function combineCases({ open, ok, clock, S, readRec, ended }) {
  const { paid, charges } = S;
  const debits = [], loads = [], combined = [], revoked = [];
  const cr = await open({ onDebit: (d) => debits.push(d), onLoad: (l) => loads.push(l), onCombined: (n) => combined.push(n), onRevoked: ({ keyId }) => { revoked.push(keyId); } });
  let n = 0;
  const buy = async (pack, o = {}) => { const id = `cs_${ended}${++n}`; const pi = paid(id, pack, o); clock.at += 1000; const c = await cr.claim(id); if (!c.key) throw new Error(`not minted: ${JSON.stringify(c)}`); return { ...c, id, pi, email: o.email || EMAIL }; };
  const spend = async (key, usd, slug = "whois") => { const a = await cr.authorize(key, usd); if (!a.ok) throw new Error(`authorize ${a.reason}`); return cr.settle(a.hash, a.heldMicro, slug, null, a.holdId); };
  const bal = async (b) => (await cr.balance(b.key)).balanceUsd;
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  const j = (x) => JSON.stringify(x);
  const fresh = () => `case${++n}@example.com`;

  // ---- the money, the payments and the figures ------------------------------
  {
    const A = await buy("credits-20"), B = await buy("credits-50");
    await spend(A.key, 5); await spend(B.key, 12.5, "dns-lookup");
    await cr.setLimits(A.keyId, EMAIL, { dailyUsd: 9, blockedCategories: ["ai"] }); await cr.setLimits(B.keyId, EMAIL, { dailyUsd: 1, blockedCategories: ["web"] });
    const before = await cr.status(), nLoads = loads.length, nDebits = debits.length;
    const plan = await cr.combineBalances(A.keyId, B.keyId, EMAIL, { plan: true });
    ok(plan.status === "ready" && plan.movedUsd === 37.5 && plan.balanceUsd === 52.5 && await bal(A) === 15 && await bal(B) === 37.5, `the plan says what would move and moves nothing (${j(plan)})`);
    const r = await cr.combineBalances(A.keyId, B.keyId, " Buyer@Example.com ");
    ok(r.status === "combined" && r.movedUsd === 37.5 && r.balanceUsd === 52.5 && await bal(A) === 52.5 && await bal(B) === 0, `the money moves to the kept key (${j(r)})`);
    const after = await cr.status();
    ok(["loadedUsd", "spentUsd", "outstandingUsd", "calls", "keys"].every((k) => after[k] === before[k]) && loads.length === nLoads && debits.length === nDebits, "every total stays as it was, and nothing is booked: no sale, no load");
    const a = await cr.balance(A.key), b = await cr.balance(B.key);
    ok(a.loadedUsd === 70 && a.spentUsd === 17.5 && a.calls === 2 && a.limits.dailyUsd === 9 && JSON.stringify(a.limits.blockedCategories) === '["ai"]', "the kept balance carries both lifetime figures, its own limits and its own May not buy list; the other one's list ends with its key");
    ok(b.disabled && b.combinedInto.keyId === A.keyId && b.combinedInto.movedUsd === 37.5, "the old key's balance names the one that holds its money");
    const old = await cr.authorize(B.key, 0.001);
    ok(!old.ok && old.reason === "combined" && old.combinedInto === A.keyId && !cr.failedLookup(old), "the old key is refused with its own reason, and is not counted as a guess");
    ok(combined.length === 1 && combined[0].keepId === A.keyId && combined[0].email === EMAIL, "the account is told once");
    const again = await cr.combineBalances(A.keyId, B.keyId, EMAIL);
    ok(again.status === "combined" && again.already && again.movedUsd === 37.5 && await bal(A) === 52.5 && combined.length === 1, "the same request again answers done and moves nothing");
    ok((await cr.combineBalances(B.keyId, A.keyId, EMAIL)).status === "closed" && await bal(A) === 52.5, "the reverse request afterwards is refused");
    const ha = await cr.historyFor(A.keyId, EMAIL), hb = await cr.historyFor(B.keyId, EMAIL);
    ok(ha.rows[0].type === "combine" && ha.rows[0].amountUsd === 37.5 && hb.rows[0].type === "combined-out" && hb.byTool[0].tool === "dns-lookup" && hb.rows.some((x) => x.type === "purchase"), "both histories say so, and the moved balance's own history stays readable");
    ok((await cr.sessionOwner(B.id)).keyId === A.keyId && (await cr.claim(B.id)).status === "claimed", "the moved purchase's account is found from its session");
    const link = await cr.claim(B.id);
    ok(link.keyId === B.keyId && link.balanceUsd == null && !j(link).includes("52.5") && !j(link).includes(A.keyId), `whoever holds only the moved purchase's link is not shown the kept balance (${j(link)})`);
    ok((await cr.issueNewKey(B.keyId, EMAIL)).status === "combined" && (await cr.requestRefund(B.key)).status === "combined", "no new key and no refund come from the closed balance; it says where to ask");
    const byId = await cr.repayDebt(B.keyId, { debt: `d_${ended}`, usd: 2.5, slug: "dns-lookup", write: true });
    ok(byId.keyId === A.keyId && await bal(A) === 55, "a debt owed to the closed key id is repaid to the kept balance");
    // A 20 (5 spent, 15 left), B 50 (12.5 spent, 2.5 of it repaid: 40 left).
    const back = await cr.requestRefundFor(A.keyId, EMAIL);
    ok(back.status === "refunded" && charges[A.pi].amount_refunded === 1500 && charges[B.pi].amount_refunded === 4000, `the refund goes back to both payments, each for its own unspent part (${charges[A.pi].amount_refunded}, ${charges[B.pi].amount_refunded})`);
    ok((await cr.combineBalances(A.keyId, B.keyId, EMAIL)).status === "combined" && await bal(A) === 0, "a repeat after the refund still moves nothing");
  }
  // ---- a part spent before the combine is never refunded -----------------------
  {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
    await spend(B.key, 18);
    await cr.combineBalances(A.keyId, B.keyId, email);
    const row = await readRec(cr, A.key);
    ok(row.payments.map((p) => `${p.pi === A.pi ? "A" : "B"}${p.usedMicro}`).join() === "A0,B18000000" && row.payments[1].from === B.keyId, "each payment keeps what had been spent of it");
    await spend(A.key, 1);
    const r = await cr.requestRefundFor(A.keyId, email);
    ok(r.status === "refunded" && charges[B.pi].amount_refunded === 200 && charges[A.pi].amount_refunded === 1900, `the newest payment is refunded only its own $2 (${charges[B.pi].amount_refunded}, ${charges[A.pi].amount_refunded})`);
  }
  // ---- three balances, one after another ------------------------------------------
  {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email }), C = await buy("credits-20", { email });
    await spend(A.key, 1); await spend(B.key, 2); await spend(C.key, 3);
    await cr.combineBalances(B.keyId, C.keyId, email);
    const r = await cr.combineBalances(A.keyId, B.keyId, email);
    ok(r.balanceUsd === 54 && await cr.liveKeyId(C.keyId) === A.keyId, "a balance combined twice is followed to where it is now");
    await cr.requestRefundFor(A.keyId, email);
    ok(charges[A.pi].amount_refunded === 1900 && charges[B.pi].amount_refunded === 1800 && charges[C.pi].amount_refunded === 1700, "and all three payments get their own part back");
  }
  // ---- discounted credits ------------------------------------------------------------
  {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email, total: 1000 });
    await spend(B.key, 10);
    await cr.combineBalances(A.keyId, B.keyId, email); // $20 paid in full, $10 of credits paid $5
    debits.length = 0;
    await spend(A.key, 3);
    ok(near(debits.reduce((a, d) => a + d.priceUsd, 0), 2.5), `a call's sale is booked at what the credits cost, both balances counted (${j(debits.map((d) => d.priceUsd))})`);
    await cr.requestRefundFor(A.keyId, email);
    ok(charges[B.pi].amount_refunded === 500 && charges[A.pi].amount_refunded === 1700, `a discounted payment is refunded at the price paid (${charges[B.pi].amount_refunded}, ${charges[A.pi].amount_refunded})`);
  }
  // ---- a dispute and a dashboard refund on a moved payment --------------------------------
  {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-50", { email });
    await cr.combineBalances(A.keyId, B.keyId, email);
    ok(await cr.disableByPaymentIntent(B.pi, "disputed", { disputeId: "dp_1" }) === A.keyId && (await cr.authorize(A.key, 0.01)).reason === "frozen", "a dispute on the moved payment freezes the kept balance");
    const C = await buy("credits-5", { email });
    ok((await cr.combineBalances(C.keyId, A.keyId, email)).status === "closed" && await bal(C) === 5, "a disputed balance cannot be combined");
    await cr.disputeLostByPaymentIntent(B.pi, 5000);
    ok(await bal(A) === 20 && (await cr.authorize(A.key, 0.01)).ok, "a dispute lost takes that payment's amount once, and the rest works again");
    const email2 = fresh(), D = await buy("credits-20", { email: email2 }), E = await buy("credits-20", { email: email2 });
    await cr.combineBalances(D.keyId, E.keyId, email2);
    charges[E.pi].amount_refunded = 500;
    ok(await cr.disableByPaymentIntent(E.pi, "refunded", { amountRefundedCents: 500, fullyRefunded: false }) === D.keyId && await bal(D) === 35, "a refund made by hand on the moved payment leaves the kept balance");
    ok((await cr.fraudWarning(E.pi, { id: "efw_1" }).catch((e) => ({ status: String(e.message) }))) && (await cr.authorize(D.key, 0.01)).reason === "frozen", "a fraud warning on the moved payment holds the kept balance");
  }
  // ---- what is refused, with nothing moved ------------------------------------------------------
  {
    const email = fresh(), A = await buy("credits-50", { email }), B = await buy("credits-100", { email }), X = await buy("credits-20", { email: fresh() });
    const c = await cr.combineBalances(A.keyId, B.keyId, email);
    ok(c.status === "over_cap" && c.sumUsd === 150 && c.capUsd === 100 && await bal(A) === 50 && await bal(B) === 100, "two balances over the cap together are refused, with the sum and the cap");
    ok((await cr.combineBalances(A.keyId, X.keyId, email)).status === "unknown" && (await cr.combineBalances(X.keyId, A.keyId, email)).status === "unknown" && (await cr.combineBalances(A.keyId, "0123456789ab", email)).status === "unknown" && await bal(X) === 20, "someone else's balance answers exactly as one that does not exist");
    ok((await cr.combineBalances(A.keyId, A.keyId, email)).status === "same", "a balance is not combined with itself");
    const C = await buy("credits-20", { email }), hold = await cr.authorize(C.key, 1);
    ok((await cr.combineBalances(A.keyId, C.keyId, email)).status === "in_flight" && (await cr.combineBalances(C.keyId, A.keyId, email)).status === "in_flight", "a call still running on either one refuses it");
    await cr.release(hold.hash, hold.heldMicro, hold.holdId);
    const st = await cr.issueStarter({ email, cents: 25 });
    ok(st.keyId && (await cr.combineBalances(A.keyId, st.keyId, email)).status === "starter" && (await cr.combineBalances(st.keyId, A.keyId, email)).status === "starter", "a starter balance is never combined");
    const camp = await buy("credits-20", { email });
    await cr.fundCampaign(camp.keyId, { campaign: `c_${ended}`, usd: 5 });
    ok((await cr.combineBalances(C.keyId, camp.keyId, email)).status === "campaign", "a balance paying for a listing still running is not combined");
    const NY = await buy("credits-5", { email, billing: { country: "US", state: "TX", postal_code: "73301" } });
    ok((await cr.combineBalances(A.keyId, NY.keyId, email)).status === "tax" && (await cr.combineBalances(A.keyId, NY.keyId, email)).why === "place", "balances billed in different places stay apart");
    await cr.revokeFor(NY.keyId, email);
    ok((await cr.combineBalances(A.keyId, NY.keyId, email)).status === "closed", "a revoked balance is not combined");
    await cr.requestRefundFor(C.keyId, email);
    ok(["closed", "refund"].includes((await cr.combineBalances(A.keyId, C.keyId, email)).status) && await bal(A) === 50, "a refunded balance is not combined");
  }
  // ---- a connected app -----------------------------------------------------------------------------
  {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email }), grant = { id: "g1", capUsd: 2 };
    const pay = async (usd) => { const a = await cr.authorizeGrant(B.keyId, usd, grant); if (a.ok) await cr.settle(a.hash, a.heldMicro, "whois", null, a.holdId); return a; };
    await pay(1.5);
    await cr.combineBalances(A.keyId, B.keyId, email);
    ok(await cr.grantSpentToday(B.keyId, "g1") === 1.5 && (await cr.grantAccount(B.keyId, "g1")).balanceUsd === 38.5, "an app of the closed balance reads the kept one, with what it spent today");
    const over = await pay(0.6), under = await pay(0.5);
    ok(!over.ok && over.reason === "daily_cap" && under.ok && under.keyId === A.keyId && await bal(A) === 38, "it pays from the kept balance under its own daily cap");
    ok((await cr.spendView(A.key, { grantsOf: async (id) => (id === B.keyId ? [{ id: "g1", app: "App", capUsd: 2 }] : []) })).apps[0].spentTodayUsd === 2, "the kept key's spend view lists it");
    ok(await cr.emailOfKeyId(B.keyId) === email, "mail about the old key id still reaches the account");
    await cr.revokeByKey(B.key);
    ok(!revoked.includes(B.keyId) && (await cr.balance(A.key)).disabled === false, "the stopped key can no longer end anything");
    await cr.revokeFor(A.keyId, email);
    ok(revoked.includes(A.keyId) && revoked.includes(B.keyId), "revoking the kept key ends the apps of both");
  }
  // ---- a top-up paid after the combine ------------------------------------------------------------------
  {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
    paid(`cs_${ended}late`, "credits-20", { email, meta: { credits_topup: B.keyId, credits_account: email } });
    await cr.combineBalances(A.keyId, B.keyId, email);
    const t = await cr.claim(`cs_${ended}late`);
    ok(t.status === "topped_up" && t.addedUsd === 20 && t.balanceUsd == null && await bal(A) === 60 && loads.at(-1).keyId === A.keyId, "a top-up begun on the closed balance loads the kept one");
  }
  // ---- credit bought from a wallet, once its balance was combined ---------------------------------
  for (const times of [0, 1, 2]) {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email }), C = await buy("credits-20", { email });
    const wallet = `0x${String(times + 1).repeat(40)}`, id = `cp_${ended}${times}`;
    const load = { id, cents: 2000, pack: "credits-20", tx: `0x${ended === "pg" ? "a" : "b"}${times}`, token: "USDC", wallet, terms: "t" };
    ok((await cr.walletTopup.paid(B.keyId, load)).ok, "a wallet loads a balance");
    if (times > 0) await cr.combineBalances(A.keyId, B.keyId, email);
    if (times > 1) await cr.combineBalances(C.keyId, A.keyId, email);
    const kept = [B, A, C][times], held = await bal(kept), nLoads = loads.length;
    const again = await cr.walletTopup.paid(B.keyId, load);
    ok(again.ok === true && again.dup === true && await bal(kept) === held && loads.length === nLoads, `after ${times} combine(s), the same credit delivered again is answered as credited, once`);
    ok(await cr.walletTopup.release(B.keyId, id) === false && await bal(kept) === held, "and there is no reservation left to release");
    // The re-screen, as src/credits-purchase-wiring.js runs it, on the row as it was bought.
    const events = [], marks = [], row = { id, keyId: B.keyId, payer: wallet, payers: [wallet], tx: load.tx, tokenLabel: "USDC" };
    const run = (freeze) => rescreenWalletFundedKeys({ rows: async () => [row], screen: (a) => (a.length ? { verdict: "listed", address: wallet, publishDate: "2026-12-01" } : { verdict: "clear" }), fundedKeys: () => cr.walletTopup.fundedKeys(), freeze, recordSanctions: async (e) => { events.push(e); }, mark: async (i, p) => { marks.push(i); }, log: () => {} });
    await run(async () => false);
    ok(events.length === 0 && marks.length === 0, "a freeze that froze nothing records nothing and leaves the row for the next refresh");
    await run((k) => cr.walletTopup.freezeListed(k));
    ok(events.length === 1 && events[0].amountUsd === 20 && marks.join() === id && (await cr.authorize(kept.key, 1)).ok === false && (await readRec(cr, kept.key)).disabledReason === "wallet-listed", `a listed wallet's $20 is frozen where it is after ${times} combine(s) (${events[0]?.amountUsd})`);
    ok(times === 0 || (await cr.authorize(B.key, 1)).reason === "combined" && (await readRec(cr, B.key)).disabledReason === "combined", "the moved record keeps its own reason");
    ok(await cr.walletTopup.freezeListed(B.keyId) === true && await cr.walletTopup.freezeListed("0123456789ab") === false && (times === 0 || (await readRec(cr, B.key)).disabledReason === "combined"), "a freeze asked by the old key id reaches the kept balance; one of no key answers false");
  }
  {
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
    await cr.combineBalances(A.keyId, B.keyId, email);
    ok(await cr.setDisabled(B.keyId, true) && (await readRec(cr, A.key)).disabledReason === "operator" && (await readRec(cr, B.key)).disabledReason === "combined", "the operator's switch by the old key id reaches the kept balance");
    await cr.setDisabled(B.keyId, false);
    const r = await cr.revokeFor(B.keyId, email);
    ok(r.status === "combined" && r.combinedInto === A.keyId && (await cr.balance(A.key)).disabled === false && !(await readRec(cr, B.key)).revokedAt, "revoking a combined id changes nothing and names the kept balance");
    let said = ""; try { await cr.createTopupCheckout(B.keyId, email, "credits-20"); } catch (e) { said = e.message; }
    ok(said.includes(A.keyId), "a top-up of the closed balance is pointed at the kept one before any payment");
  }
  // ---- races --------------------------------------------------------------------------------------------------
  {
    const other = await open({ onCombined: (n) => combined.push(n) });
    combined.length = 0;
    const email = fresh(), A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
    const rs = await Promise.all([cr, other, cr, other].map((c) => c.combineBalances(A.keyId, B.keyId, email)));
    ok(rs.every((r) => r.status === "combined") && rs.filter((r) => !r.already).length === 1 && combined.length === 1 && await bal(A) === 40, `one request sent four times at once moves the money once (${rs.map((r) => (r.already ? "again" : r.status)).join()})`);
    const C = await buy("credits-20", { email }), D = await buy("credits-20", { email });
    const second = await open(); // opened now: the file store reads its key list when it opens
    const x = await Promise.all([cr.combineBalances(C.keyId, D.keyId, email), second.combineBalances(D.keyId, C.keyId, email)]);
    ok(x.map((r) => r.status).sort().join() === "closed,combined" && await bal(C) + await bal(D) === 40, `opposite requests at once: one wins, no deadlock, $40 stays $40 (${x.map((r) => r.status)})`);
    let paidCalls = 0, refusedCalls = 0, lost = 0, moved = 0;
    for (let i = 0; i < 12; i++) {
      const mail = fresh(), K = await buy("credits-5", { email: mail }), M = await buy("credits-5", { email: mail });
      // The call lands before, between and after the combine's own steps.
      // The first call is made before the combine starts, the last once it is done.
      const late = async (done) => { if (i === 11) await done; for (let k = 0; k < i && i < 11; k++) await (i % 2 ? Promise.resolve() : new Promise((r) => setTimeout(r, 1))); return cr.authorize(M.key, 1); };
      const early = i === 0 ? await cr.authorize(M.key, 1) : null;
      const go = cr.combineBalances(K.keyId, M.keyId, mail);
      const [comb, call] = await Promise.all([go, early || late(go)]);
      if (call.ok) { await cr.settle(call.hash, call.heldMicro, "whois", null, call.holdId); paidCalls++; } else if (call.reason === "combined") refusedCalls++;
      if (comb.status === "combined") moved++;
      const held = (await readRec(cr, K.key)).heldMicro || 0;
      const sum = await bal(K) + await bal(M) + held / 1e6;
      if (!near(sum, call.ok ? 9 : 10)) lost++;
    }
    ok(lost === 0 && paidCalls + refusedCalls === 12 && paidCalls > 0 && refusedCalls > 0 && moved > 0, `a call racing the combine is either paid from the old balance or refused, and no cent is lost (${paidCalls} paid, ${refusedCalls} refused, ${moved} combined)`);
  }
  return { cr, buy, spend, bal };
}
