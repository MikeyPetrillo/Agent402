// "Works on phone" on the catalog page (/tools): a tool a person can run from
// the Claude app on a phone through the hosted connector with nothing else
// set up. Derived from the catalog, never listed by hand:
//   - free: on the proof-of-work tier (isComputePayable: src/free-tier.js
//     minus WALLET_ONLY_SLUGS), which the hosted connector runs with no
//     wallet and no install;
//   - text in: no required input holds file bytes (a field its schema
//     describes as base64 data, such as an image or a compressed payload);
//   - text out: its answer is JSON, not raw bytes (binaryTypesOf).
import { isComputePayable } from "./pow.js";
import { binaryTypesOf } from "./tool-media-type.js";

export const PHONE_READY_DEFINITION = "Works on phone: free on the hosted connector, with text in and text out (no file or image to send).";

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

export function isPhoneReady(tool) {
  return Boolean(tool && isComputePayable(tool) && !binaryTypesOf(tool) && !takesFileBytes(tool));
}
