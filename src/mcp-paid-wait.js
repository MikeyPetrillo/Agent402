// How long the hosted connector waits for one blocking call, in a leaf module
// so a page (src/phone-ready.js) reads the same bound src/mcp-http.js runs
// with: a paid call whose run budget outlasts the wait cannot be paid from
// credits on the connector (payOverCredits refuses it as a long call).
import { needsAsyncOrWait } from "./slow-sync-window.js";

export const MCP_REQ_DEADLINE_MS = Number(process.env.AGENT402_MCP_REQ_DEADLINE_MS) || 30_000;
// A blocking paid call's loopback ends this long before the request deadline,
// so the tool result (not a transport error) is what the caller sees.
export const PAID_LOOPBACK_TIMEOUT_MS = Math.max(1_000, MCP_REQ_DEADLINE_MS - 2_500);
/** A paid call too long for the connector's blocking wait. */
export const isLongConnectorCall = (def) => needsAsyncOrWait(def?.asyncProfile, PAID_LOOPBACK_TIMEOUT_MS / 1000);
