// The sponsored listings switch and the names its copy reads, with no imports,
// so a page module (/terms, /privacy, /llms.txt) can read them without loading
// the campaign store or the payment modules (src/sponsored-listing.js).

/** Off unless SPONSORED_LISTINGS is exactly "on". */
export const sponsoredListingsEnabled = (env = process.env) => String(env?.SPONSORED_LISTINGS ?? "").trim() === "on";
export const AD_LABEL = "Ad";
export const SPONSORED_POLICY_PATH = "/sponsored";
export const ADVERTISING_TERMS_PATH = "/advertising-terms";
/** How long a served sponsored redemption's (tool, wallet) record is kept. */
export const REDEMPTION_KEEP_MONTHS = 13;

/** Did the caller turn ads off? HTTP sponsored=off|false|0|no, MCP false. */
export function sponsoredOptOut(v) {
  if (v === false || v === 0) return true;
  return typeof v === "string" && ["off", "false", "0", "no"].includes(v.trim().toLowerCase());
}
