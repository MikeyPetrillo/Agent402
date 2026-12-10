// Ownership proofs for the x402 discovery readers: a signature of this
// server's origin ("https://agent402.tools", no trailing slash) made with the
// key of an address the 402s pay to, so a reader can tell the listing is the
// payee's own. The readers take them at /.well-known/x402 `ownershipProofs`
// and /openapi.json `x-discovery.ownershipProofs`, and check each one by
// recovering the signer of an EIP-191 personal message over the origin.
//
// The server never holds a receiving wallet's key: the operator signs the
// origin once, offline, and sets X402_OWNERSHIP_PROOFS (a comma list of
// 0x-prefixed 65-byte signatures). At boot each one is checked the way the
// readers check it, against this server's own origin and its EVM payTo
// addresses; only a proof that recovers to one of them is served. Unset,
// malformed or not matching: nothing is served and the reason is logged by
// class (never the value). EVM signatures only.
import { recoverMessageAddress } from "viem";

const SIG_RE = /^0x[0-9a-fA-F]{130}$/;
export const OWNERSHIP_PROOFS_MAX = 8;

/** The proofs a variable lists, in order: well-formed ones only, at most
 *  OWNERSHIP_PROOFS_MAX, each once. `malformed` counts the rest. */
export function parseOwnershipProofs(raw) {
  const items = String(raw || "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const proofs = [];
  let malformed = 0;
  for (const it of items) {
    if (!SIG_RE.test(it)) { malformed += 1; continue; }
    const lower = it.toLowerCase();
    if (!proofs.includes(lower) && proofs.length < OWNERSHIP_PROOFS_MAX) proofs.push(lower);
  }
  return { proofs, malformed };
}

/** The origin a reader signs over: scheme, host and port of BASE_URL. */
export function originOf(baseUrl) {
  try { return new URL(String(baseUrl)).origin; } catch { return ""; }
}

/** The proofs that recover to one of `payTos` (EVM addresses) over `origin`. */
export async function verifyOwnershipProofs({ proofs, origin, payTos }) {
  const want = new Set((payTos || []).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""))).map((a) => a.toLowerCase()));
  const verified = [];
  let unmatched = 0;
  if (!origin || !want.size) return { verified, unmatched: (proofs || []).length };
  for (const signature of proofs || []) {
    let signer = "";
    try { signer = (await recoverMessageAddress({ message: origin, signature })).toLowerCase(); } catch { signer = ""; }
    if (want.has(signer)) verified.push(signature);
    else unmatched += 1;
  }
  return { verified, unmatched };
}

let served = [];

/** The verified proofs this server serves (empty until initOwnershipProofs). */
export function ownershipProofsServed() { return served.slice(); }

/** Boot: read X402_OWNERSHIP_PROOFS, keep the proofs that verify. Logs counts
 *  and reason classes only. */
export async function initOwnershipProofs({ baseUrl, payTos, env = process.env, log = console } = {}) {
  served = [];
  const { proofs, malformed } = parseOwnershipProofs(env.X402_OWNERSHIP_PROOFS);
  if (!proofs.length && !malformed) return served;
  const { verified, unmatched } = await verifyOwnershipProofs({ proofs, origin: originOf(baseUrl), payTos });
  served = verified;
  if (malformed || unmatched) log.warn?.(`[ownership-proofs] serving ${verified.length}; not served: ${malformed} malformed, ${unmatched} not signed by a receiving address over this origin`);
  return served.slice();
}

/** Test hook. */
export function _setServedForTest(list) { served = Array.isArray(list) ? list.slice() : []; }
