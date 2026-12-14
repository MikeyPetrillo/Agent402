// What "routable" actually requires, written once and derived.
//
// Four surfaces used to say "Only sellers with proven on-chain settlement are
// routable" as an absolute. It stopped being one on 2026-09-02, when the
// unproven Solana tier shipped: a seller whose payTo is under the settlement
// floor but whose chain is readable IS routable, up to a small per-call ceiling,
// flagged `sellerProof: "unproven"` on the receipt. The tier is env-controlled (SOR_SVM_UNPROVEN_MAX_USD), and it is
// LIVE on the default, so a page that types the absolute is wrong today and a
// page that types the exception would be wrong the day the tier is switched
// off. Derive both from the same function the router reads.
import { svmUnprovenAllowanceAtomic } from "./solana-buyer.js";
import { baseUnprovenAllowanceUsd, evmUnprovenAllowanceByChain } from "./base-unproven.js";

/** The unproven-tier ceiling in dollars, or 0 when the tier is disabled. */
export function unprovenAllowanceUsd() {
  return Number(svmUnprovenAllowanceAtomic()) / 1e6;
}

/**
 * One sentence about what a seller must prove to be paid by our router.
 * Reads as an absolute only when the exception is actually switched off. It
 * names the chains the unproven tier runs on, never its ceilings, caps or its
 * place in the router's order: public text says that the tier is bounded, not
 * the figures or the order that bound it (a seller reads its own lane on its
 * seller-trust answer).
 */
export function routingProofSentence() {
  const chains = [];
  if (baseUnprovenAllowanceUsd() > 0) chains.push("Base");
  if (unprovenAllowanceUsd() > 0) chains.push("Solana");
  // The other EVM chains the operator lists share Base's tier.
  for (const [c] of Object.entries(evmUnprovenAllowanceByChain())) chains.push(c[0].toUpperCase() + c.slice(1));
  if (!chains.length) return "Sellers are routable on proven on-chain settlement.";
  const list = chains.length > 1 ? `${chains.slice(0, -1).join(", ")} and ${chains[chains.length - 1]}` : chains[0];
  return `Sellers are routable on proven on-chain settlement, with one exception: on ${list}, a seller with no settlement history yet can also be paid, under a small per-call ceiling, and is flagged unproven on the receipt.`;
}

/**
 * How the router chooses a seller, as public text says it, written once. Pages
 * say that the router chooses among the sellers listed for the task, never the
 * order it compares them in: that order is a contract field of /api/route
 * (why.tiebreaks, src/route-order.js), not page prose. A judgment model
 * (src/tool-judge.js) may pick one candidate or decline them all.
 */
export function routerChoiceSentence() {
  return "The router chooses among the sellers listed for the task; a judgment model can pick the one that does the job, or decline them all.";
}
