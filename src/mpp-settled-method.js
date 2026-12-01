// Which pay-before-or-around-the-handler method a request was paid by: one
// reader for the gates that are NOT the x402 dispatcher (Tempo, card, and
// Lightning, whose payment is final before the request runs). The sale, the
// hang-up debt, the charged-failure debt, the receipt and the router report
// read the method here, so a new method is one branch in this file, not one
// in every reader. Each flag must be an OWN property set to exactly true by
// the gate that verified it (a polluted prototype never makes a request paid).
export const PRE_HANDLER_METHODS = Object.freeze(["tempo", "stripe", "lightning"]);

const own = (req, k) => !!req && typeof req === "object" && Object.hasOwn(req, k) && req[k] === true;

/** "tempo" | "stripe" | "lightning" | null: the method that settled this request. */
export function mppSettledMethod(req) {
  if (own(req, "tempoSettled")) return "tempo";
  if (own(req, "stripeSettled")) return "stripe";
  if (own(req, "lightningSettled")) return "lightning";
  return null;
}
/** True while a non-x402 gate owns this request's payment (the paywall steps aside). */
export function mppGateOwnsPayment(req) {
  return own(req, "tempoSettling") || own(req, "stripeSettling") || own(req, "lightningSettling");
}
/** The network name a sale and a debt are booked under. */
export function mppSettledNetwork(req) { return mppSettledMethod(req); }
/** The wire each Lightning surface books under: the MPP method, the x402
 *  `lnbtc` scheme, or the L402 header pair. One network ("lightning"). */
export const LIGHTNING_WIRES = Object.freeze({ mpp: "mpp-lightning", lnbtc: "x402-lnbtc", l402: "l402" });
/** The wire a sale and a debt are booked under. */
export function mppSettledWire(req) {
  const m = mppSettledMethod(req);
  if (m === "lightning") return LIGHTNING_WIRES[lightningPaymentOf(req)?.surface] || LIGHTNING_WIRES.mpp;
  return m ? `mpp-${m}` : null;
}
/** True when this request's payment was final before its handler ran (a
 *  refusal or a hang-up after that point is a charged failure, owed). */
export function paidBeforeHandler(req) { return own(req, "lightningSettled"); }

/** The Lightning payment a request was settled by (gate-set), or null. */
export function lightningPaymentOf(req) {
  if (!own(req, "lightningSettled") || !Object.hasOwn(req, "lightningPayment")) return null;
  const p = req.lightningPayment;
  return p && typeof p === "object" && typeof p.paymentHash === "string" ? p : null;
}
