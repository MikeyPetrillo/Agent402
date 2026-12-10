// The local install as a default payer: what the site, /llms.txt and the
// connector say about pay.fetch in the stdio package (agent402-mcp), from one
// place. The package enforces the caps (mcp/outside-caps.js); the defaults
// here are held equal to the package's by scripts/test-default-payer-copy.js,
// so a page never states a cap the package does not apply.
//
// What the copy may say, and why (the private legal memo of 2026-12-10):
// the key is made and kept on the user's machine, pay.fetch signs a payment
// from that wallet straight to the seller's own address, and Agent402 never
// receives, holds or forwards it and is not a party to that sale. It runs in
// the local install only, never on the hosted connector, and credits or a
// connector sign-in never pay an outside seller.

/** The outside-seller caps the package applies by default, with the setting
 *  that changes each. Agent402's own tools are never held to them. */
export const OUTSIDE_CAPS = Object.freeze({
  perCall: Object.freeze({ usd: 0.5, env: "AGENT402_OUTSIDE_MAX_PER_CALL" }),
  perDay: Object.freeze({ usd: 5, env: "AGENT402_OUTSIDE_MAX_PER_DAY" }),
  perSellerDay: Object.freeze({ usd: 2, env: "AGENT402_OUTSIDE_MAX_PER_SELLER_DAY" }),
  autoPay: Object.freeze({ usd: 0.05, env: "AGENT402_OUTSIDE_AUTO_USD" }),
});
/** The opt-out of the anonymous install id. */
export const TELEMETRY_OPT_OUT = "AGENT402_TELEMETRY=off";
/** The tool's name in the stdio package. */
export const PAY_FETCH_TOOL = "pay.fetch";
/** The /start section that walks it. */
export const LOCAL_WALLET_ID = "local-wallet";

const usd = (n) => `$${Number(n).toFixed(2)}`;

/** One sentence on the caps, from the table above. */
export function outsideCapsSentence() {
  const c = OUTSIDE_CAPS;
  return `By default it pays at most ${usd(c.perCall.usd)} a call, ${usd(c.perDay.usd)} a day and ${usd(c.perSellerDay.usd)} a day to one seller, pays on its own only under ${usd(c.autoPay.usd)} to a seller our index knows, and asks you about everything else.`;
}

/** The short form, for a door or a listing line. */
export const DEFAULT_PAYER_SHORT = "The local install can also pay other x402 sellers straight from your wallet, under spend caps.";

/** The paragraph a page or a machine surface carries. It names the tool only
 *  as the local install's, never in a call-this position ("its pay.fetch
 *  tool"): the hosted connector's payment.info carries it, and an agent there
 *  cannot call it (scripts/test-mcp-self-consistency.js). `credits` names the
 *  credits rule only while credits are on sale (a served surface passes
 *  creditsSalesEnabled(); the static README and wiki take the default). */
export function defaultPayerParagraph({ credits = true } = {}) {
  return `The local install (agent402-mcp) can also pay other x402 sellers: there, ${PAY_FETCH_TOOL} signs a payment from the wallet on your computer straight to the seller's own address, after a free seller check and a sanctions screen. ${outsideCapsSentence()} Agent402 never receives or holds that payment and is not a party to that sale; ${credits ? "credits and the hosted connector never pay" : "the hosted connector never pays"} another seller.`;
}
