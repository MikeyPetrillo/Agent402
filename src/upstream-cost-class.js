// Which routes cost this service something real each time their handler runs,
// read from each tool's own definition (never a list kept here):
//   - "model": the tool is model-backed (`modelBacked`, which server.js also
//     sets on every gateway tier and on a pack that runs a model-backed step);
//   - "own-wallet": its handler spends one of this server's wallets
//     (`spendsOwnWallet`: an outside seller's price, or network gas);
//   - "outside-seller": it buys its answer from an outside seller
//     (`paysThirdPartySeller`, src/third-party-routes.js);
//   - "metered": its price is quoted per request from the upstream's own
//     rates (`quote` or `tierQuote`), so its cost moves with the request.
// A tool whose only upstream is a read of a public or flat-rate source
// carries none of these marks and is not in the class.
//
// Two readers:
//   - the payment replay guard (src/replay-topology.js): a route in the class
//     always needs the shared claim, so a store that does not answer refuses
//     the call before its handler runs instead of letting two containers each
//     run it on one payment;
//   - the proof-of-work gate (src/server.js): a free-tier tool in the class is
//     refused, never served on the local check, when the shared table does
//     not answer (src/pow.js claimSolution).
import { paysThirdParty } from "./third-party-routes.js";

/** The marks above that `def` carries, in that order. `modelBacked` lets the
 *  caller pass the catalog's derived answer (a pack inherits its steps'). */
export function upstreamCostReasons(def, { modelBacked = undefined } = {}) {
  if (!def || typeof def !== "object") return [];
  const out = [];
  if ((modelBacked === undefined ? def.modelBacked === true : modelBacked === true)) out.push("model");
  if (def.spendsOwnWallet === true) out.push("own-wallet");
  if (paysThirdParty(def)) out.push("outside-seller");
  if (typeof def.quote === "function" || typeof def.tierQuote === "function") out.push("metered");
  return out;
}

/** True when a run of this route costs something real upstream. */
export const hasUpstreamCostPerCall = (def, opts) => upstreamCostReasons(def, opts).length > 0;
