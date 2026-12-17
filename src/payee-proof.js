// A receiving address as served. A payee is a seller's own value: the decode
// rule (src/payee-address.js) keeps only an address in its network's shape,
// but a Solana address is any 32 bytes, so text written in the base58 alphabet
// passes it. A Solana payee is therefore served visibly only when our own
// Solana board saw it settle (src/solana-leaderboard.js solanaPayeeSettled);
// one it never saw rides in the row's sellerProvided envelope (`payees`, a list
// of { network, payTo }, untrusted). Other networks are served by the decode
// rule as before (EVM is 20 hex bytes; Algorand and Stellar carry checksums).
// Internal readers (the router, the scans, the seller lookup) read the stored
// rows and are unchanged: this is the served form only.
import { payeeAddressOk } from "./payee-address.js";
import { solanaPayeeSettled } from "./solana-leaderboard.js";
import { addSellerProvided, networkIdOk } from "./listing-text.js";

export const PAYEES_ENVELOPE_MAX = 16;
const isSolana = (net) => String(net).trim().toLowerCase().startsWith("solana");

/** True when `addr` is served visibly as `net`'s payee. */
export function payeeShown(net, addr, settled = solanaPayeeSettled) {
  return payeeAddressOk(net, addr) && (!isSolana(net) || settled(addr) === true);
}

/** A payee map ({ net: addr } or, with list, { net: [addr] }) split into the
 *  visible map and the unproven payees ([{ network, payTo }], decodable only). */
export function splitPayees(m, { list = false, settled = solanaPayeeSettled } = {}) {
  const shown = {}, unproven = [];
  if (!m || typeof m !== "object") return { shown: m, unproven };
  for (const [net, v] of Object.entries(m)) {
    // A payee is served under a network only when the key is one
    // (networkIdOk): a phrase written as a network key is never shown.
    if (!networkIdOk(net)) continue;
    const addrs = list ? (Array.isArray(v) ? v : []) : [v];
    const kept = [];
    for (const a of addrs) {
      if (payeeShown(net, a, settled)) kept.push(a);
      else if (payeeAddressOk(net, a) && unproven.length < PAYEES_ENVELOPE_MAX && !unproven.some((u) => u.network === net && u.payTo === a)) unproven.push({ network: net, payTo: a });
    }
    if (list) { if (kept.length) shown[net] = kept; } else if (kept.length) shown[net] = kept[0];
  }
  return { shown, unproven };
}

/** `obj` (a seller row or detail) with payToByNetwork and payTosByNetwork as
 *  served: unproven payees moved into its sellerProvided envelope. */
export function servePayeeFields(obj, { settled = solanaPayeeSettled } = {}) {
  if (!obj || typeof obj !== "object") return obj;
  const out = { ...obj };
  const unproven = [];
  const add = (list) => { for (const u of list) if (unproven.length < PAYEES_ENVELOPE_MAX && !unproven.some((x) => x.network === u.network && x.payTo === u.payTo)) unproven.push(u); };
  if ("payToByNetwork" in obj) { const r = splitPayees(obj.payToByNetwork, { settled }); out.payToByNetwork = r.shown; add(r.unproven); }
  if ("payTosByNetwork" in obj) { const r = splitPayees(obj.payTosByNetwork, { list: true, settled }); out.payTosByNetwork = r.shown; add(r.unproven); }
  if (unproven.length) { const env = addSellerProvided(obj.sellerProvided, { payees: unproven }); if (env) out.sellerProvided = env; }
  return out;
}
