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
//
// The lookup is unauthenticated, so the count is bounded per client address
// (limiterKey: an IPv6 /64 is one client): at most PAYER_CHECKS_PER_MIN and
// PAYER_CHECKS_PER_HOUR events per address (past them the lookup is answered
// as before and not counted), and at most INSTALLS_PER_ADDRESS_DAY distinct
// install digests per address per UTC day (past it the event carries no
// install). A caller can still mint ids, so the install figure is a bound on
// what one address can add, never proof of independent installs.
import { createHash } from "node:crypto";
import { createLimiter, limiterKey } from "./rate-limit.js";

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

export const PAYER_CHECKS_PER_MIN = 20;
export const PAYER_CHECKS_PER_HOUR = 120;
export const INSTALLS_PER_ADDRESS_DAY = 3;
const ADDRESSES_MAX = 20_000;

/** A counter: note(req, route, capture) counts one lookup under the bounds above. */
export function createPayerCheckCounter({ perMin = PAYER_CHECKS_PER_MIN, perHour = PAYER_CHECKS_PER_HOUR, installsPerAddressDay = INSTALLS_PER_ADDRESS_DAY, now = () => Date.now() } = {}) {
  const limiter = createLimiter("payer-check", { perMin, perHour });
  const installs = new Map(); // client key -> { day, set of install digests }
  const installFor = (client, install) => {
    if (!install) return null;
    const day = new Date(now()).toISOString().slice(0, 10);
    let e = installs.get(client);
    if (!e || e.day !== day) {
      if (e) installs.delete(client);
      if (installs.size >= ADDRESSES_MAX) installs.delete(installs.keys().next().value);
      installs.set(client, (e = { day, seen: new Set() }));
    }
    if (e.seen.has(install)) return install;
    if (e.seen.size >= installsPerAddressDay) return null;
    e.seen.add(install);
    return install;
  };
  return function note(req, route, capture) {
    try {
      const ev = payerCheckEvent(req, route);
      if (!ev || typeof capture !== "function") return;
      const client = limiterKey(String(req?.ip || req?.socket?.remoteAddress || "?").trim());
      if (limiter.check(client).limited) return;
      capture({ ...ev, install: installFor(client, ev.install) });
    } catch { /* telemetry never changes the answer */ }
  };
}

const counter = createPayerCheckCounter();

/** Count one lookup through `capture` (capturePostHogPayerCheck); never throws. */
export function notePayerCheck(req, route, capture) {
  counter(req, route, capture);
}
