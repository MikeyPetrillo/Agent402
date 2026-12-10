// Sponsored campaign budgets: the money side of src/sponsored-listing.js,
// which only records what happens here. server.js hands in the credits
// store and the refund ledger, so the campaign module reaches no money path.
//
//   - A budget paid from a credits balance is taken off that key when the
//     campaign is created (`fundCampaignBudget`, before the campaign is
//     stored; a store write that fails gives it back), once per campaign.
//   - When the campaign has ended and no call is in flight on it
//     (`closeCampaignBudget`), what it did not spend goes back: to the same
//     credits key at once, or, for a card budget, as an owed row in the
//     refund ledger (network "card", evidence `sponsored:<id>`) with its due
//     date CARD_REFUND_DAYS after the end, read by the refund alarm like every
//     other owed row and repaid by a person through the card processor. A
//     credits key that cannot take the budget back (its purchase refunded, or
//     the key disabled) is booked owed the same way (network "credits", payer
//     the key id), for the operator's credits repay.
//   - A dispute on the key changes this only by its outcome. While one is
//     open, or closed with an outcome a person has not resolved, the close
//     waits (nothing returned, booked owed or voided). A won dispute takes
//     nothing back, so the budget closes as above. A lost one settles what it
//     took back that the balance did not hold (src/credits.js keeps that share
//     per key, across the campaigns outstanding when it was lost): that much of
//     the unspent budget is settled by the dispute ("settledUsd"; state
//     "dispute-settled" when it is all of it) and only the rest is returned or
//     booked owed. A budget booked owed before such a loss is rebooked by
//     `voidDisputedBudgetOwed` (the same minute job): the rest owed under a new
//     evidence, then the earlier row voided, so the budget is never repaid on
//     top of the dispute.

export const CARD_REFUND_DAYS = 30;
export const SPONSORED_REFUND_SLUG = "sponsored-listing";
const DAY_MS = 86_400_000;
const MICRO = 1_000_000;
const err = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/** The refund ledger evidence of a campaign's unspent budget. */
export const budgetEvidence = (id) => `sponsored:${id}`;

/** What a campaign has not spent (micro-dollars), with nothing in flight. */
export function unspentMicro(c) {
  return Math.max(0, Math.round((Number(c?.budgetMicro) || 0) - (Number(c?.committedMicro) || 0) - (Number(c?.heldMicro) || 0)));
}

/** Take a credits-funded campaign's budget off its key. A card budget needs
 *  nothing here. Throws 503 when credits are not on this server, 409 when
 *  the key cannot pay it. */
export async function fundCampaignBudget(c, { credits }) {
  if (c?.funding?.method !== "credits") return { funded: false };
  if (!credits || typeof credits.fundCampaign !== "function") throw err(503, "credits are not on this server, so a credits budget cannot be taken");
  const r = await credits.fundCampaign(c.funding.reference, { campaign: c.id, usd: c.budgetMicro / MICRO });
  if (!r || r.refused) throw err(409, `funding.reference: ${r?.refused || "the credits store did not answer"}`);
  return { funded: true, amountUsd: r.amountUsd };
}

/** Give a credits budget back whole (the campaign was never stored). */
export async function undoCampaignBudget(c, { credits }) {
  if (c?.funding?.method !== "credits" || typeof credits?.returnCampaignFunds !== "function") return null;
  return credits.returnCampaignFunds(c.funding.reference, { campaign: c.id, usd: c.budgetMicro / MICRO });
}

/**
 * The close of an ended campaign's budget, or null when it must wait (not
 * ended, a call in flight, or already closed). `recordOwed` is the refund
 * ledger's recordRefundOwedVerdict. Throws 503 when the ledger did not take
 * the write (the next close tries again).
 */
export async function closeCampaignBudget(c, { credits, recordOwed, now = Date.now() }) {
  if (!c || c.status !== "ended" || c.budgetClose || (Number(c.heldMicro) || 0) > 0) return null;
  const micro = unspentMicro(c);
  const at = new Date(now).toISOString();
  const method = c.funding?.method === "credits" ? "credits" : "card";
  const usd = micro / MICRO;
  if (!(micro > 0)) return { method, usd: 0, state: "nothing-unspent", at };
  let settledMicro = 0;
  if (method === "credits" && typeof credits?.returnCampaignFunds === "function") {
    const r = await credits.returnCampaignFunds(c.funding.reference, { campaign: c.id, usd });
    // A dispute on the key is still being decided: the close waits for it.
    if (r?.reason === "dispute-pending") return null;
    settledMicro = Math.min(micro, Math.max(0, Math.round((Number(r?.settledUsd) || 0) * MICRO)));
    const settled = settledMicro > 0 ? { settledUsd: settledMicro / MICRO } : {};
    if (r && !r.refused) return settledMicro >= micro ? { method, usd, state: "dispute-settled", ...settled, at } : { method, usd, state: "returned", ...settled, ...(settledMicro > 0 ? { returnedUsd: (micro - settledMicro) / MICRO } : {}), at };
  }
  const owedMicro = micro - settledMicro;
  const ended = Date.parse(String(c.endedAt || "")) || now;
  const dueBy = new Date(ended + CARD_REFUND_DAYS * DAY_MS).toISOString();
  const v = await recordOwed(owedRow(c, method, owedMicro, budgetEvidence(c.id), dueBy));
  if (v !== "minted" && v !== "exists") throw err(503, "the refund ledger did not take the unspent budget; the next close tries again");
  return { method, usd, state: "owed", ...(settledMicro > 0 ? { settledUsd: settledMicro / MICRO, owedUsd: owedMicro / MICRO } : {}), evidence: budgetEvidence(c.id), dueBy, at };
}

function owedRow(c, method, micro, tx, dueBy) {
  return {
    slug: SPONSORED_REFUND_SLUG,
    network: method,
    payer: method === "credits" ? c.funding.reference : null,
    priceUsd: micro / MICRO,
    tx,
    note: `unspent budget of sponsored campaign ${c.id}, ${method === "card" ? `refund to card payment ${c.funding?.reference}` : `return to credits key ${c.funding?.reference}`} by ${dueBy.slice(0, 10)}`,
  };
}

export const DISPUTE_SETTLED_NOTE = "unspent sponsored budget on a credits key: settled by a lost dispute, not repaid";
export const DISPUTE_REBOOKED_NOTE = "unspent sponsored budget on a credits key: settled in part by a lost dispute, the rest rebooked owed";

/** The evidence of a credits budget's owed row once lost disputes have
 *  settled `settledMicro` of it: the close's own evidence while nothing past
 *  the close is settled, `sponsored:<id>#<micro>` after. */
export const rebookedEvidence = (id, settledMicro) => `${budgetEvidence(id)}#${Math.round(settledMicro)}`;

/**
 * A credits campaign whose unspent budget was booked owed, on a key that has
 * since lost a dispute: what the loss took back is settled, never repaid on
 * top of it. All of it settled: the owed row is voided. Part of it: the rest
 * is booked owed under rebookedEvidence, then the earlier row is voided (in
 * that order, so a failed void is tried again next minute and a failed booking
 * voids nothing). While a dispute is being decided nothing changes. Returns
 * true when a row was voided. `voidOwed` is the refund ledger's
 * voidOwedOnClaim, `recordOwed` its recordRefundOwedVerdict;
 * `credits.campaignDisputeShare` reads and settles the key's share; `rowOf`
 * (the ledger's refundByEvidence), when given, skips a campaign whose row is
 * no longer owed before the key is read, so a settled campaign costs the
 * minute job no key read.
 */
export async function voidDisputedBudgetOwed(c, { credits, voidOwed, recordOwed = null, rowOf = null }) {
  if (!c || c.funding?.method !== "credits" || c.budgetClose?.state !== "owed") return false;
  const first = budgetEvidence(c.id);
  if (typeof rowOf === "function") {
    const row = await rowOf(first);
    // A row voided by a partial settlement continues under its rebooked rows.
    if (row && row.status !== "owed" && !(row.status === "void" && String(row.note || "").includes(DISPUTE_REBOOKED_NOTE))) return false;
  }
  if (typeof credits?.campaignDisputeShare !== "function" || typeof voidOwed !== "function") return false;
  const unspent = Math.round((Number(c.budgetClose.usd) || 0) * MICRO);
  const base = Math.max(0, Math.round((Number(c.budgetClose.settledUsd) || 0) * MICRO));
  const share = await credits.campaignDisputeShare(c.funding.reference, { campaign: c.id, usd: unspent / MICRO });
  if (!share || share.pending) return false;
  const settled = Math.min(unspent, Math.round((Number(share.settledUsd) || 0) * MICRO));
  if (!(settled > base)) return false;
  // Every row this budget has been owed under, oldest first.
  const steps = (Array.isArray(share.stepsUsd) ? share.stepsUsd : []).map((x) => Math.round(Number(x) * MICRO)).filter((x) => x > base && x < settled);
  const chain = [first, ...[...new Set(steps)].sort((a, b) => a - b).map((x) => rebookedEvidence(c.id, x))];
  const rows = typeof rowOf === "function" ? await Promise.all(chain.map((ev) => rowOf(ev))) : chain.map(() => null);
  // A row already paid (or being paid) means the budget went back: nothing to settle.
  if (rows.some((row) => row && row.status !== "owed" && row.status !== "void")) return false;
  if (settled < unspent) {
    if (typeof recordOwed !== "function") return false;
    const dueBy = c.budgetClose.dueBy || new Date((Date.parse(String(c.endedAt || "")) || Date.now()) + CARD_REFUND_DAYS * DAY_MS).toISOString();
    const v = await recordOwed(owedRow(c, "credits", unspent - settled, rebookedEvidence(c.id, settled), dueBy));
    if (v !== "minted" && v !== "exists") return false;
  }
  const note = settled < unspent ? DISPUTE_REBOOKED_NOTE : DISPUTE_SETTLED_NOTE;
  let voided = false;
  for (let i = 0; i < chain.length; i++) {
    if (rows[i] && rows[i].status !== "owed") continue;
    if ((await voidOwed(chain[i], note)) === true) voided = true;
  }
  return voided;
}
