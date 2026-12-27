// How many requests the hosted connector takes from one caller, in a leaf
// module so the pages that publish the figures read the ones the transport
// enforces (src/mcp-http.js).
//
// Two counts, each per client address (per account for an app signed in
// through the connector sign-in). A tools/call that pays (an x402 payment or
// an MPP credential in `_meta` that the paywall takes, or a paid tool under a
// sign-in whose credits cover it) is counted on neither: a paid call meets no
// request limit here, as on its HTTP route. Every other request meets the
// first. A call that goes to a paywall and whose payment is refused (it does
// not verify, the wallet or the balance does not cover it, it was used
// before, a cap the user set stops it) is counted on the second, and past it
// such a call is refused until the count resets. The second count's variables
// keep the names they had when it counted every call that carried a payment.
import { MAX_CALLS_PER_BURST, MAX_CALLS_PER_WINDOW } from "./rate-limit.js";

export const MCP_REQ_PER_MIN = Number(process.env.AGENT402_MCP_REQ_PER_MIN) || Math.max(60, MAX_CALLS_PER_BURST * 3);
export const MCP_REQ_PER_HOUR = Number(process.env.AGENT402_MCP_REQ_PER_HOUR) || Math.max(600, MAX_CALLS_PER_WINDOW * 3);
export const MCP_REFUSED_PAY_PER_MIN = Number(process.env.AGENT402_MCP_PAID_REQ_PER_MIN) || MCP_REQ_PER_MIN * 5;
export const MCP_REFUSED_PAY_PER_HOUR = Number(process.env.AGENT402_MCP_PAID_REQ_PER_HOUR) || MCP_REQ_PER_HOUR * 5;

const n = (v) => v.toLocaleString("en-US");
/** "300 a minute and 3,000 an hour": calls whose payment was refused. */
export const MCP_REFUSED_PAY_WORDS = `${n(MCP_REFUSED_PAY_PER_MIN)} a minute and ${n(MCP_REFUSED_PAY_PER_HOUR)} an hour`;
/** "60 a minute and 600 an hour": every request that is not a paid call. */
export const MCP_REQ_WORDS = `${n(MCP_REQ_PER_MIN)} a minute and ${n(MCP_REQ_PER_HOUR)} an hour`;
