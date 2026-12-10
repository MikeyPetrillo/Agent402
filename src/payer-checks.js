// The stdio package's seller checks, counted for the default-payer metrics
// (installs active on two or more days, outside calls checked).
//
// pay.fetch in agent402-mcp reads /api/index?seller= and /api/reputation?seller=
// with `purpose=pay` before it pays an outside seller from the user's own
// wallet, and, unless the user set AGENT402_TELEMETRY=off, sends a random
// install id in `X-Agent402-Install` (32 lowercase hex characters, made on the
// user's machine, tied to no wallet, key or person). Only a lookup that says
// purpose=pay is counted. The id is never stored or sent on as given: the
// event carries a one-way digest of it (INSTALL_DIGEST_LEN hex characters), so
// two days of one install can be joined and nothing else can be. A header in
// any other shape is dropped and the lookup is counted with no install.
// The seller looked up is not recorded.
import { createHash } from "node:crypto";

export const INSTALL_HEADER = "x-agent402-install";
const INSTALL_RE = /^[0-9a-f]{32}$/;
export const INSTALL_DIGEST_LEN = 16;

/** The install digest for a header value, or null for any other shape. */
export function installDigest(raw) {
  const v = typeof raw === "string" ? raw : "";
  if (!INSTALL_RE.test(v)) return null;
  return createHash("sha256").update(`agent402-install:${v}`).digest("hex").slice(0, INSTALL_DIGEST_LEN);
}

/** The event for one seller-check lookup, or null when it is not a pay check.
 *  `route` is "index" or "reputation". */
export function payerCheckEvent(req, route) {
  if (String(req?.query?.purpose || "") !== "pay") return null;
  if (route !== "index" && route !== "reputation") return null;
  const header = typeof req?.get === "function" ? req.get(INSTALL_HEADER) : req?.headers?.[INSTALL_HEADER];
  return { route, install: installDigest(header) };
}

/** Count one lookup through `capture` (capturePostHogPayerCheck); never throws. */
export function notePayerCheck(req, route, capture) {
  try {
    const ev = payerCheckEvent(req, route);
    if (ev && typeof capture === "function") capture(ev);
  } catch { /* telemetry never changes the answer */ }
}
