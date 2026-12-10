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
//   - A key whose purchase is disputed is the exception: the dispute settles
//     that money, so its budget is never owed again. The close books nothing
//     (state "dispute-settled"), and a row booked owed before the dispute came
//     is voided by `voidDisputedBudgetOwed` (the same minute job), so neither
//     the refund alarm nor a repay reads it as owed.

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
  if (method === "credits" && typeof credits?.returnCampaignFunds === "function") {
    const r = await credits.returnCampaignFunds(c.funding.reference, { campaign: c.id, usd });
    if (r && !r.refused) return { method, usd, state: "returned", at };
    if (r?.reason === "disputed") return { method, usd, state: "dispute-settled", at };
  }
  const ended = Date.parse(String(c.endedAt || "")) || now;
  const dueBy = new Date(ended + CARD_REFUND_DAYS * DAY_MS).toISOString();
  const v = await recordOwed({
    slug: SPONSORED_REFUND_SLUG,
    network: method,
    payer: method === "credits" ? c.funding.reference : null,
    priceUsd: usd,
    tx: budgetEvidence(c.id),
    note: `unspent budget of sponsored campaign ${c.id}, ${method === "card" ? `refund to card payment ${c.funding?.reference}` : `return to credits key ${c.funding?.reference}`} by ${dueBy.slice(0, 10)}`,
  });
  if (v !== "minted" && v !== "exists") throw err(503, "the refund ledger did not take the unspent budget; the next close tries again");
  return { method, usd, state: "owed", evidence: budgetEvidence(c.id), dueBy, at };
}

export const DISPUTE_SETTLED_NOTE = "unspent sponsored budget on a credits key whose purchase is disputed: settled by the dispute, not repaid";

/**
 * A credits campaign whose unspent budget was booked owed, on a key whose
 * purchase is now disputed: the owed row is voided (an OWED row only, by its
 * evidence), so the budget is not repaid on top of the dispute. Returns true
 * when a row was voided, false otherwise. `voidOwed` is the refund ledger's
 * voidOwedOnClaim; `credits.campaignKeyDisputed` reads the key; `rowOf` (the
 * ledger's refundByEvidence), when given, skips a row no longer owed before
 * the key is read, so a settled campaign costs the minute job no key read.
 */
export async function voidDisputedBudgetOwed(c, { credits, voidOwed, rowOf = null }) {
  if (!c || c.funding?.method !== "credits" || c.budgetClose?.state !== "owed") return false;
  if (typeof rowOf === "function") { const row = await rowOf(budgetEvidence(c.id)); if (row && row.status !== "owed") return false; }
  if (typeof credits?.campaignKeyDisputed !== "function" || typeof voidOwed !== "function") return false;
  if ((await credits.campaignKeyDisputed(c.funding.reference)) !== true) return false;
  return (await voidOwed(budgetEvidence(c.id), DISPUTE_SETTLED_NOTE)) === true;
}
