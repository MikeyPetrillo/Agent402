// A payment carried in a JSON-RPC body, as the header its HTTP route would
// read: an x402 payment or an MPP credential in an MCP request's params._meta,
// or an x402 payment in an A2A message's metadata. The region gate judges a
// request by its headers before any body is parsed (src/sanctioned-regions.js),
// so it reads these once the body is.
import { credentialHeaderFromMeta } from "./mcp-mpp.js";

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const signatureOf = (payment) => { try { return Buffer.from(JSON.stringify(payment)).toString("base64"); } catch { return "unreadable"; } };

/** { "payment-signature" } or { authorization } for the first payment `body`
 *  carries, else null. `authorization`: the request's own header; a tool call
 *  under a connector sign-in (a402m_) spends its credits balance, so it counts
 *  as paid the way a credits key does. */
export function bodyPaymentHeaders(body, authorization = "") {
  for (const rpc of (Array.isArray(body) ? body : [body]).slice(0, 1000)) {
    const params = isObj(rpc) && isObj(rpc.params) ? rpc.params : null;
    if (!params) continue;
    const x402 = params._meta?.["x402/payment"] ?? params.message?.metadata?.["x402.payment.payload"];
    if (x402 !== undefined && x402 !== null) return { "payment-signature": signatureOf(x402) };
    const mpp = credentialHeaderFromMeta(params._meta);
    if (mpp) return { authorization: mpp };
    if (rpc.method === "tools/call" && /^Bearer\s{1,8}a402m_/i.test(String(authorization || ""))) return { authorization: "Bearer a402_connector" };
  }
  return null;
}
