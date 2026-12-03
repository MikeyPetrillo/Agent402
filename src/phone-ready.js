// "Works on phone" on the catalog page (/tools): a tool a person can run from
// the Claude app on a phone through the hosted connector, with no local
// server and no wallet. Derived from the catalog, never listed by hand:
//   - payable from the phone: free on the proof-of-work tier
//     (isComputePayable: src/free-tier.js minus WALLET_ONLY_SLUGS), which the
//     hosted connector runs with nothing set up; or, while card credits are
//     on sale AND the connector sign-in is on (creditsConnectorOn), a priced
//     tool the credits gate pays: not wallet-identity-bound
//     (isIdentityBoundRoute) and not one that buys from an outside seller
//     (paysThirdParty), the two classes the credits gate refuses, and not a
//     call longer than the connector's blocking wait (isLongConnectorCall,
//     which payOverCredits refuses): the checks src/mcp-http.js
//     creditsConnectorPays makes;
//   - text in: no required input holds file bytes (a field its schema
//     describes as base64 data, such as an image or a compressed payload);
//   - text out: its answer is JSON, not raw bytes (binaryTypesOf).
import { isComputePayable } from "./pow.js";
import { binaryTypesOf } from "./tool-media-type.js";
import { isIdentityBoundRoute } from "./payments.js";
import { paysThirdParty } from "./third-party-routes.js";
import { creditsConnectorOn } from "./credits-sales.js";
import { isLongConnectorCall } from "./mcp-paid-wait.js";

/** What the filter means with no card path (free tools only). */
export const PHONE_READY_DEFINITION = "Works on phone: free on the hosted connector, with text in and text out (no file or image to send).";
/** What it means while the connector signs in to card credits. */
export const PHONE_READY_CARD_DEFINITION = "Works on phone: runs from the Claude app on your phone with no install and no wallet, with text in and text out (no file or image to send). Free tools need nothing more; paid ones are paid from card credits after you sign in to the connector.";
/** The sentence the page prints, read from the same switch the set uses. */
export const phoneReadyDefinition = ({ cardCredits = creditsConnectorOn() } = {}) => (cardCredits ? PHONE_READY_CARD_DEFINITION : PHONE_READY_DEFINITION);

/** True when a required input of the tool takes file bytes as base64. */
export function takesFileBytes(tool) {
  const schema = tool?.discovery?.inputSchema;
  const props = schema && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema?.required) ? schema.required : [];
  return required.some((k) => {
    const p = props[k];
    if (!p || typeof p !== "object") return false;
    if (p.contentEncoding === "base64") return true;
    return /^\s*base64\b/i.test(String(p.description || ""));
  });
}

/** True when card credits pay this tool through the connector sign-in. */
export function creditsPayOnConnector(tool) {
  return Boolean(tool && !isComputePayable(tool) && !tool.identityBound && !isIdentityBoundRoute(tool) && !paysThirdParty(tool) && !isLongConnectorCall(tool));
}

export function isPhoneReady(tool, { cardCredits = creditsConnectorOn() } = {}) {
  if (!tool || binaryTypesOf(tool) || takesFileBytes(tool)) return false;
  return isComputePayable(tool) || (cardCredits && creditsPayOnConnector(tool));
}
