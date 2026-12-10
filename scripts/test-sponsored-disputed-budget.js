// A sponsored campaign's unspent credits budget on a key whose purchase is
// disputed (src/sponsored-budget.js, src/credits.js returnCampaignFunds and
// campaignKeyDisputed): the dispute settles that money, so the close books no
// owed row, and an owed row booked before the dispute came is voided. Controls:
// a key whose purchase was refunded, and a key the operator disabled, are still
// owed the budget, and an undisputed key takes it back.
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
const recordOwed = async (row) => { owed.push(row); return "minted"; };
const owedFor = (c) => owed.filter((r) => r.tx === budget.budgetEvidence(c.id));

try {
  const [kDisputed, kLost, kRefunded, kOperator, kClean, kLate, kLateCtl] = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(mint));
  ok([kDisputed, kLost, kRefunded, kOperator, kClean, kLate, kLateCtl].every((k) => typeof k.keyId === "string" && k.keyId), "seven credits keys are minted into a real store");

  const cDisputed = await endedCampaign(kDisputed);
  const cLost = await endedCampaign(kLost);
  const cRefunded = await endedCampaign(kRefunded);
  const cOperator = await endedCampaign(kOperator);
  const cClean = await endedCampaign(kClean);

  await credits.disableByPaymentIntent(kDisputed.pi, "disputed", { disputeId: "dp_1" });
  await credits.disableByPaymentIntent(kLost.pi, "disputed", { disputeId: "dp_2" });
  await credits.disputeLostByPaymentIntent(kLost.pi, { amountCents: CREDIT_PACKS["credits-20"].cents });
  await credits.disableByPaymentIntent(kRefunded.pi, "refunded", { amountRefundedCents: CREDIT_PACKS["credits-20"].cents, fullyRefunded: true });
  await credits.setDisabled(kOperator.keyId, true);

  ok((await credits.campaignKeyDisputed(kDisputed.keyId)) === true && (await credits.campaignKeyDisputed(kLost.keyId)) === true, "a key with an open dispute, and one whose dispute was lost, read as disputed");
  ok((await credits.campaignKeyDisputed(kRefunded.keyId)) === false && (await credits.campaignKeyDisputed(kOperator.keyId)) === false && (await credits.campaignKeyDisputed(kClean.keyId)) === false && (await credits.campaignKeyDisputed("000000000000")) === null, "control: a refunded, an operator-disabled and a clean key read as not disputed; an unknown key reads null");

  const closeDisputed = await budget.closeCampaignBudget(cDisputed, { credits, recordOwed });
  ok(closeDisputed?.state === "dispute-settled" && owedFor(cDisputed).length === 0, `an open dispute: the unspent budget is settled by the dispute, nothing booked owed (${JSON.stringify(closeDisputed)})`);
  const closeLost = await budget.closeCampaignBudget(cLost, { credits, recordOwed });
  ok(closeLost?.state === "dispute-settled" && owedFor(cLost).length === 0, `a lost dispute: nothing booked owed (${JSON.stringify(closeLost)})`);

  const closeRefunded = await budget.closeCampaignBudget(cRefunded, { credits, recordOwed });
  ok(closeRefunded?.state === "owed" && owedFor(cRefunded).length === 1 && owedFor(cRefunded)[0].network === "credits" && owedFor(cRefunded)[0].payer === kRefunded.keyId, `control: a refunded (undisputed) key is still owed the budget (${JSON.stringify(closeRefunded)})`);
  const closeOperator = await budget.closeCampaignBudget(cOperator, { credits, recordOwed });
  ok(closeOperator?.state === "owed" && owedFor(cOperator).length === 1, `control: an operator-disabled (undisputed) key is still owed the budget (${JSON.stringify(closeOperator)})`);
  const closeClean = await budget.closeCampaignBudget(cClean, { credits, recordOwed });
  ok(closeClean?.state === "returned" && owedFor(cClean).length === 0, `control: a clean key takes the budget back (${JSON.stringify(closeClean)})`);

  // A lost dispute on a key the operator then disabled: the stronger disable
  // cause does not hide the dispute, which still settles the budget.
  const kBoth = await mint(8);
  const cBoth = await endedCampaign(kBoth);
  await credits.disableByPaymentIntent(kBoth.pi, "disputed", { disputeId: "dp_4" });
  await credits.disputeLostByPaymentIntent(kBoth.pi, { amountCents: CREDIT_PACKS["credits-20"].cents });
  await credits.setDisabled(kBoth.keyId, true);
  const closeBoth = await budget.closeCampaignBudget(cBoth, { credits, recordOwed });
  ok(closeBoth?.state === "dispute-settled" && owedFor(cBoth).length === 0, `a lost dispute on a key the operator also disabled: nothing booked owed (${JSON.stringify(closeBoth)})`);

  // A row booked owed before the dispute came is voided by the sweep.
  const cLate = await endedCampaign(kLate);
  const cLateCtl = await endedCampaign(kLateCtl);
  await credits.setDisabled(kLate.keyId, true);
  await credits.setDisabled(kLateCtl.keyId, true);
  const lateClose = await budget.closeCampaignBudget(cLate, { credits, recordOwed });
  const lateCtlClose = await budget.closeCampaignBudget(cLateCtl, { credits, recordOwed });
  ok(lateClose?.state === "owed" && lateCtlClose?.state === "owed", "two operator-disabled keys have their budgets booked owed");
  await credits.disableByPaymentIntent(kLate.pi, "disputed", { disputeId: "dp_3" });
  const voided = [];
  const voidOwed = async (evidence, note) => { voided.push({ evidence, note }); return true; };
  const rows = {};
  const rowOf = (ev) => rows[ev] || { status: "owed" };
  ok((await budget.voidDisputedBudgetOwed({ ...cLate, budgetClose: lateClose }, { credits, voidOwed, rowOf })) === true && voided.length === 1 && voided[0].evidence === budget.budgetEvidence(cLate.id) && voided[0].note === budget.DISPUTE_SETTLED_NOTE, "a budget booked owed before its key's purchase was disputed is voided");
  ok((await budget.voidDisputedBudgetOwed({ ...cLateCtl, budgetClose: lateCtlClose }, { credits, voidOwed, rowOf })) === false && voided.length === 1, "control: an owed budget on an undisputed key stays owed");
  rows[budget.budgetEvidence(cLate.id)] = { status: "void" };
  ok((await budget.voidDisputedBudgetOwed({ ...cLate, budgetClose: lateClose }, { credits, voidOwed, rowOf })) === false && voided.length === 1, "a row no longer owed is not voided again");
  ok((await budget.voidDisputedBudgetOwed({ ...cRefunded, funding: { method: "card", reference: "pi_x" }, budgetClose: { state: "owed" } }, { credits, voidOwed, rowOf })) === false, "control: a card budget is never voided by the credits sweep");

  // The server wires the sweep to the refund ledger in the minute job.
  const server = serverSource();
  const job = /setInterval\(contained\("sponsored-refresh"[\s\S]*?\}\), 60_000\)/.exec(server)?.[0] || "";
  ok(/voidDisputedBudgetOwed\(c, \{ credits: _credits, voidOwed: voidOwedOnClaim, rowOf: refundByEvidence \}\)/.test(job), "the minute job voids a disputed key's owed budget through the refund ledger");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
