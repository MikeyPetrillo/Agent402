// GET /api/payee-screen?address=<payTo>: the free screen the stdio package's
// pay.fetch reads before it signs a payment from the user's own wallet to an
// outside seller. It answers one fact about one address: whether it is on the
// OFAC SDN list this server already holds for its own payouts
// (src/tools/sanctions-kit.js sanctionsAddressListed, the same map and the
// same address forms: EVM folded to lowercase, base58 and the rest as given).
//
// The answer is the yes or no alone. It never names the entity, the SDN id or
// the asset (the paid sanctions-wallet tool does that), so this route is not a
// free copy of the screening tool, and a caller learns nothing about an
// address beyond what the payment decision needs. Counted per address (an
// IPv6 /64 as one) on its own limiter; a refusal carries Retry-After.
//
//   200 { address, listed, list: "OFAC SDN", loaded: true }
//   400 an address that is missing or not an address shape
//   429 over the per-address budget (Retry-After)
//   503 { loaded: false } while no list is held: the caller cannot treat
//       this as "not listed" (pay.fetch warns and asks instead)
//
// Nothing is stored: no address, no caller, no count beyond the limiter's
// in-memory window.

export const PAYEE_SCREEN_PATH = "/api/payee-screen";

/** An address shape the screen reads: EVM hex, or a base58 / base32 / bech32
 *  form of a chain address. Anything else is a 400 before the list is read. */
const ADDRESS_RE = /^(?:0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[A-Z2-7]{56,58}|[a-z0-9]{1,16}1[02-9ac-hj-np-z]{20,90})$/;

export function payeeAddressShape(v) {
  return typeof v === "string" && v.length <= 128 && ADDRESS_RE.test(v.trim()) ? v.trim() : null;
}

/**
 * The route handler. `listed(address)` is sanctionsAddressListed's shape:
 * { ok: true } | { ok: false, reason: "listed" | "unavailable" }.
 * `limit(req)` returns the limiter's verdict ({ limited, retryAfterSeconds }).
 */
export function createPayeeScreenRoute({ listed, limit = () => ({ limited: false }) }) {
  return (req, res) => {
    res.set("Cache-Control", "no-store");
    const rl = limit(req);
    if (rl?.limited) {
      res.set("Retry-After", String(Math.max(1, Number(rl.retryAfterSeconds) || 60)));
      return res.status(429).json({ error: "too many screens from this address; retry after the time in Retry-After" });
    }
    const address = payeeAddressShape(typeof req.query.address === "string" ? req.query.address : "");
    if (!address) return res.status(400).json({ error: "name one payee address: ?address=<0x... or a chain address>" });
    let v;
    try { v = listed(address); } catch { v = { ok: false, reason: "unavailable" }; }
    if (!v || (v.ok === false && v.reason !== "listed")) {
      res.set("Retry-After", "300");
      return res.status(503).json({ loaded: false, error: "the sanctions list is not loaded on this server, so this address cannot be screened now" });
    }
    return res.json({ address, listed: v.ok === false, list: "OFAC SDN", loaded: true });
  };
}
