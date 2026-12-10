// A sponsored campaign's unspent credits budget on a key with a dispute
// (src/sponsored-budget.js, src/credits.js returnCampaignFunds and
// campaignDisputeShare): only a LOST dispute settles the budget, and only up
// to what it took back that the balance did not hold. While a dispute is open
// or in review the close waits (nothing returned, owed or voided); a won
// dispute leaves the normal close (returned, or owed when the key cannot take
// it). An owed row booked before a loss is voided, or rebooked for the rest
// after a partial loss, so the budget is never refunded twice. Controls: a
// refunded and an operator-disabled key are still owed the budget, a clean key
// takes it back, and a campaign funded after a loss is not settled by it.
//
// Real credits store (file backend in a temp dir), stub refund ledger writers.
//   node scripts/test-sponsored-disputed-budget.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const TMP = mkdtempSync(join(tmpdir(), "sponsored-disputed-"));
looseCreditsChecks();
process.env.CREDITS_SALES = "on";

const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
const budget = await import("../src/sponsored-budget.js");

const sessions = {}, charges = {};
const stripe = {
  checkout: { sessions: { create: async () => ({ id: "cs_x", url: "https://checkout.stripe.com/c/cs_x" }), retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
  refunds: { create: async () => ({ id: "re_1", status: "succeeded" }), retrieve: async () => ({}), list: async () => ({ data: [] }) },
};
const credits = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(TMP, "credits"), log: () => {} });
const mint = async (n) => {
  sessions[`cs_${n}`] = { id: `cs_${n}`, mode: "payment", payment_status: "paid", payment_intent: `pi_${n}`, customer_details: { email: `buyer${n}@example.com` }, metadata: { credits_pack: "credits-20" } };
  charges[`pi_${n}`] = { amount: CREDIT_PACKS["credits-20"].cents, amount_refunded: 0 };
  const k = await credits.claim(`cs_${n}`);
  return { ...k, pi: `pi_${n}` };
};

let seq = 0;
// A campaign funded from the key, ended with its whole budget unspent.
async function endedCampaign(key, usd = 3) {
  const c = { id: `cmp_${String(++seq).padStart(12, "0")}`, funding: { method: "credits", reference: key.keyId }, budgetMicro: usd * 1e6, committedMicro: 0, heldMicro: 0 };
  const f = await budget.fundCampaignBudget(c, { credits });
  if (f.funded !== true) throw new Error(`fund failed for ${key.keyId}`);
  return { ...c, status: "ended", endedAt: "2027-01-01T00:00:00.000Z" };
}
const owed = [];
const owedFor = (c) => owed.filter((r) => r.tx === budget.budgetEvidence(c.id));

try {
  const PACK = CREDIT_PACKS["credits-20"].cents;
  const bal = async (k) => Number(await credits.balanceById(k.keyId));
  const ledger = {}; // evidence -> row, as the refund ledger keeps it
  const voided = [];
  const recordOwed = async (row) => { owed.push(row); if (ledger[row.tx]) return "exists"; ledger[row.tx] = { ...row, status: "owed" }; return "minted"; };
  const voidOwed = async (evidence, note) => { const r = ledger[evidence]; if (!r || r.status !== "owed") return false; r.status = "void"; r.note = `${r.note}; ${note}`; voided.push({ evidence, note }); return true; };
  const rowOf = (ev) => ledger[ev] || null;
  const sweep = (c, close) => budget.voidDisputedBudgetOwed({ ...c, budgetClose: close }, { credits, voidOwed, recordOwed, rowOf });

  // 1. Open, then WON: the close waits while open, and the won dispute returns the budget.
  const kWon = await mint(1);
  const cWon = await endedCampaign(kWon, 10);
  const funded = await bal(kWon);
  await credits.disableByPaymentIntent(kWon.pi, "disputed", { disputeId: "dp_1" });
  const waitOpen = await budget.closeCampaignBudget(cWon, { credits, recordOwed });
  ok(waitOpen === null && owedFor(cWon).length === 0 && (await bal(kWon)) === funded, `an open dispute holds the close: nothing returned or owed (${JSON.stringify(waitOpen)})`);
  await credits.disputeClosed(kWon.pi, { won: true, status: "won", disputeId: "dp_1" });
  const closeWon = await budget.closeCampaignBudget(cWon, { credits, recordOwed });
  ok(closeWon?.state === "returned" && closeWon.settledUsd === undefined && (await bal(kWon)) === funded + 10 && owedFor(cWon).length === 0, `a won dispute: the unspent budget goes back to the key (${JSON.stringify(closeWon)}, balance ${funded} -> ${await bal(kWon)})`);
  const again = await budget.closeCampaignBudget(cWon, { credits, recordOwed });
  ok(again?.state === "returned" && (await bal(kWon)) === funded + 10, "a second close of the returned budget moves nothing");

  // 2. A dispute closed with an outcome a person must review holds the close too.
  const kReview = await mint(2);
  const cReview = await endedCampaign(kReview, 4);
  await credits.disableByPaymentIntent(kReview.pi, "disputed", { disputeId: "dp_2" });
  await credits.disputeClosed(kReview.pi, { won: false, status: "under_review", disputeId: "dp_2" });
  ok((await budget.closeCampaignBudget(cReview, { credits, recordOwed })) === null && owedFor(cReview).length === 0, "a dispute in review holds the close");
  await credits.resolveDispute(kReview.keyId, kReview.pi, "won");
  ok((await budget.closeCampaignBudget(cReview, { credits, recordOwed }))?.state === "returned", "resolved as won, the budget goes back");

  // 3. LOST in full: the dispute took the whole payment back; the budget is settled by it.
  const kLost = await mint(3);
  const cLost = await endedCampaign(kLost, 10);
  await credits.disableByPaymentIntent(kLost.pi, "disputed", { disputeId: "dp_3" });
  ok((await budget.closeCampaignBudget(cLost, { credits, recordOwed })) === null, "the close waits while the dispute that is later lost is open");
  await credits.disputeLostByPaymentIntent(kLost.pi, { amountCents: PACK });
  const closeLost = await budget.closeCampaignBudget(cLost, { credits, recordOwed });
  ok(closeLost?.state === "dispute-settled" && closeLost.settledUsd === 10 && owedFor(cLost).length === 0 && (await bal(kLost)) === 0, `a lost dispute: the budget is settled by it, nothing returned or owed (${JSON.stringify(closeLost)})`);

  // 4. LOST in part: $15 of the $20 payment, with $10 of budget out and $10 on
  // the balance: the balance covers $10, so the dispute settles $5 of the budget
  // and the other $5 goes back.
  const kPart = await mint(4);
  const cPart = await endedCampaign(kPart, 10);
  await credits.disableByPaymentIntent(kPart.pi, "disputed", { disputeId: "dp_4" });
  await credits.disputeClosed(kPart.pi, { won: false, status: "lost", amountCents: 1500, disputeId: "dp_4" });
  const closePart = await budget.closeCampaignBudget(cPart, { credits, recordOwed });
  ok(closePart?.state === "returned" && closePart.settledUsd === 5 && closePart.returnedUsd === 5 && (await bal(kPart)) === 5 && owedFor(cPart).length === 0, `a partial loss settles only what it took back; the rest goes back (${JSON.stringify(closePart)}, balance ${await bal(kPart)})`);

  // 5. A partial loss on a key that cannot take the rest back: the rest is owed.
  const kPartOwed = await mint(5);
  const cPartOwed = await endedCampaign(kPartOwed, 10);
  await credits.disableByPaymentIntent(kPartOwed.pi, "disputed", { disputeId: "dp_5" });
  await credits.disputeLostByPaymentIntent(kPartOwed.pi, { amountCents: 1500 });
  await credits.setDisabled(kPartOwed.keyId, true);
  const closePartOwed = await budget.closeCampaignBudget(cPartOwed, { credits, recordOwed });
  ok(closePartOwed?.state === "owed" && closePartOwed.settledUsd === 5 && closePartOwed.owedUsd === 5 && owedFor(cPartOwed).length === 1 && owedFor(cPartOwed)[0].priceUsd === 5, `a partial loss on an operator-disabled key: the rest is booked owed, the settled part is not (${JSON.stringify(closePartOwed)})`);
  ok((await sweep(cPartOwed, closePartOwed)) === false && voided.length === 0, "the sweep leaves a row the close already settled alone");

  // 6. A campaign funded AFTER a loss is not settled by it.
  const kAfter = await mint(6);
  await credits.disableByPaymentIntent(kAfter.pi, "disputed", { disputeId: "dp_6" });
  await credits.disputeLostByPaymentIntent(kAfter.pi, { amountCents: 500 });
  const cAfter = await endedCampaign(kAfter, 5);
  const afterFunded = await bal(kAfter);
  const closeAfter = await budget.closeCampaignBudget(cAfter, { credits, recordOwed });
  ok(closeAfter?.state === "returned" && closeAfter.settledUsd === undefined && (await bal(kAfter)) === afterFunded + 5, `control: a loss before the campaign was funded settles none of it (${JSON.stringify(closeAfter)})`);

  // 7. Controls: refunded and operator-disabled keys are still owed; a clean key gets it back.
  const [kRefunded, kOperator, kClean] = await Promise.all([7, 8, 9].map(mint));
  const cRefunded = await endedCampaign(kRefunded);
  const cOperator = await endedCampaign(kOperator);
  const cClean = await endedCampaign(kClean);
  await credits.disableByPaymentIntent(kRefunded.pi, "refunded", { amountRefundedCents: PACK, fullyRefunded: true });
  await credits.setDisabled(kOperator.keyId, true);
  const closeRefunded = await budget.closeCampaignBudget(cRefunded, { credits, recordOwed });
  ok(closeRefunded?.state === "owed" && owedFor(cRefunded).length === 1 && owedFor(cRefunded)[0].network === "credits" && owedFor(cRefunded)[0].payer === kRefunded.keyId && owedFor(cRefunded)[0].priceUsd === 3, `control: a refunded key is still owed the budget (${JSON.stringify(closeRefunded)})`);
  const closeOperator = await budget.closeCampaignBudget(cOperator, { credits, recordOwed });
  ok(closeOperator?.state === "owed" && owedFor(cOperator).length === 1, `control: an operator-disabled key is still owed the budget (${JSON.stringify(closeOperator)})`);
  const cleanFunded = await bal(kClean);
  const closeClean = await budget.closeCampaignBudget(cClean, { credits, recordOwed });
  ok(closeClean?.state === "returned" && owedFor(cClean).length === 0 && (await bal(kClean)) === cleanFunded + 3, `control: a clean key takes the budget back (${JSON.stringify(closeClean)})`);

  // 8. A lost dispute on a key the operator also disabled: the stronger disable
  // cause does not hide the loss, which still settles the budget.
  const kBoth = await mint(10);
  const cBoth = await endedCampaign(kBoth);
  await credits.disableByPaymentIntent(kBoth.pi, "disputed", { disputeId: "dp_10" });
  await credits.disputeLostByPaymentIntent(kBoth.pi, { amountCents: PACK });
  await credits.setDisabled(kBoth.keyId, true);
  const closeBoth = await budget.closeCampaignBudget(cBoth, { credits, recordOwed });
  ok(closeBoth?.state === "dispute-settled" && owedFor(cBoth).length === 0, `a lost dispute on a key the operator also disabled: nothing booked owed (${JSON.stringify(closeBoth)})`);

  // 9. A row booked owed BEFORE a dispute: held while open, kept owed when won,
  // voided when lost in full, rebooked for the rest when lost in part.
  const [kLateWon, kLateLost, kLatePart] = await Promise.all([11, 12, 13].map(mint));
  const cLateWon = await endedCampaign(kLateWon, 10);
  const cLateLost = await endedCampaign(kLateLost, 10);
  const cLatePart = await endedCampaign(kLatePart, 10);
  for (const k of [kLateWon, kLateLost, kLatePart]) await credits.setDisabled(k.keyId, true);
  const lateWon = await budget.closeCampaignBudget(cLateWon, { credits, recordOwed });
  const lateLost = await budget.closeCampaignBudget(cLateLost, { credits, recordOwed });
  const latePart = await budget.closeCampaignBudget(cLatePart, { credits, recordOwed });
  ok([lateWon, lateLost, latePart].every((x) => x?.state === "owed" && x.usd === 10), "three operator-disabled keys have their budgets booked owed");
  for (const [k, n] of [[kLateWon, 11], [kLateLost, 12], [kLatePart, 13]]) await credits.disableByPaymentIntent(k.pi, "disputed", { disputeId: `dp_${n}` });
  ok((await sweep(cLateWon, lateWon)) === false && (await sweep(cLateLost, lateLost)) === false && voided.length === 0, "an owed row is not voided while its key's dispute is open");
  await credits.disputeClosed(kLateWon.pi, { won: true, status: "won", disputeId: "dp_11" });
  ok((await sweep(cLateWon, lateWon)) === false && ledger[budget.budgetEvidence(cLateWon.id)].status === "owed", "a won dispute leaves the owed row owed");
  await credits.disputeLostByPaymentIntent(kLateLost.pi, { amountCents: PACK });
  ok((await sweep(cLateLost, lateLost)) === true && ledger[budget.budgetEvidence(cLateLost.id)].status === "void" && voided.at(-1).note === budget.DISPUTE_SETTLED_NOTE, "a loss covering the whole budget voids the owed row");
  ok((await sweep(cLateLost, lateLost)) === false, "a row no longer owed is not voided again");
  await credits.disputeLostByPaymentIntent(kLatePart.pi, { amountCents: 1500 });
  const n0 = voided.length;
  ok((await sweep(cLatePart, latePart)) === true && ledger[budget.budgetEvidence(cLatePart.id)].status === "void" && ledger[budget.rebookedEvidence(cLatePart.id, 5e6)]?.status === "owed" && ledger[budget.rebookedEvidence(cLatePart.id, 5e6)].priceUsd === 5 && voided.length === n0 + 1, "a partial loss voids the owed row and rebooks only the rest owed");
  ok((await sweep(cLatePart, latePart)) === false && voided.length === n0 + 1 && owed.filter((r) => r.tx === budget.rebookedEvidence(cLatePart.id, 5e6)).length <= 2 && ledger[budget.rebookedEvidence(cLatePart.id, 5e6)].status === "owed", "a second sweep changes nothing (the rest stays owed once)");
  ok((await budget.voidDisputedBudgetOwed({ ...cRefunded, funding: { method: "card", reference: "pi_x" }, budgetClose: { state: "owed", usd: 3 } }, { credits, voidOwed, recordOwed, rowOf })) === false, "control: a card budget is never voided by the credits sweep");

  // 10. Only campaigns not yet given back when the dispute is lost share it.
  // $20 key: A $3 (returned before the loss), R $4 (booked owed, then repaid to
  // the key before the loss), O $8 (outstanding). Balance $5 + 3 + 4 = $12; a
  // $15 loss takes $12 off the balance and $3 that it did not hold: only O
  // shares that $3. C ($2), funded after the loss, shares none of it.
  const kShare = await mint(14);
  const cA = await endedCampaign(kShare, 3);
  const cR = await endedCampaign(kShare, 4);
  const cO = await endedCampaign(kShare, 8);
  ok((await budget.closeCampaignBudget(cA, { credits, recordOwed }))?.state === "returned", "A is given back before the loss");
  await credits.setDisabled(kShare.keyId, true);
  const closeR = await budget.closeCampaignBudget(cR, { credits, recordOwed });
  await credits.setDisabled(kShare.keyId, false);
  const repaidR = await credits.repayDebt(kShare.keyId, { debt: budget.budgetEvidence(cR.id), usd: 4, slug: budget.SPONSORED_REFUND_SLUG, write: true });
  ok(closeR?.state === "owed" && repaidR?.amountUsd === 4 && (await bal(kShare)) === 12, `R is booked owed and repaid to the key before the loss (balance ${await bal(kShare)})`);
  await credits.disableByPaymentIntent(kShare.pi, "disputed", { disputeId: "dp_14" });
  await credits.disputeLostByPaymentIntent(kShare.pi, { amountCents: 1500 });
  const shareR = await credits.campaignDisputeShare(kShare.keyId, { campaign: cR.id, usd: 4 });
  ok(shareR?.settledUsd === 0, `a campaign repaid before the loss shares none of it (${JSON.stringify(shareR)})`);
  const shareA = await credits.campaignDisputeShare(kShare.keyId, { campaign: cA.id, usd: 3 });
  ok(shareA?.settledUsd === 0, `a campaign given back before the loss shares none of it (${JSON.stringify(shareA)})`);
  const closeO = await budget.closeCampaignBudget(cO, { credits, recordOwed });
  ok(closeO?.state === "returned" && closeO.settledUsd === 3 && closeO.returnedUsd === 5 && (await bal(kShare)) === 5, `the outstanding campaign settles exactly the $3 the loss took past the balance and gets $5 back (${JSON.stringify(closeO)}, balance ${await bal(kShare)})`);
  const cC = await endedCampaign(kShare, 2);
  const closeC = await budget.closeCampaignBudget(cC, { credits, recordOwed });
  ok(closeC?.state === "returned" && closeC.settledUsd === undefined && (await bal(kShare)) === 5, `a campaign funded after the loss gets its whole budget back (${JSON.stringify(closeC)})`);

  // The server wires the sweep to the refund ledger in the minute job.
  const server = serverSource();
  const job = /setInterval\(contained\("sponsored-refresh"[\s\S]*?\}\), 60_000\)/.exec(server)?.[0] || "";
  ok(/voidDisputedBudgetOwed\(c, \{ credits: _credits, voidOwed: voidOwedOnClaim, recordOwed: recordRefundOwedVerdict, rowOf: refundByEvidence \}\)/.test(job), "the minute job settles a lost dispute's owed budget through the refund ledger");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
