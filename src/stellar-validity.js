// When a Stellar payment expires, read before a run.
//
// A Stellar payment's signed authorization entries each name the last ledger
// they are valid in. The batch tool (src/tools/batch-kit.js) reads it before
// it runs a batch, and the unconfirmed-settlement answer (src/payments.js)
// names it. The ledger now is estimated from one Horizon read a minute, a
// ledger counted at LEDGER_SECONDS, about what they take: on a fresh reading
// the time left is right to a few seconds. A reading older than
// ANCHOR_KEEP_MS is not used, and a failed read is not repeated for a
// minute. A payment, or a clock, that cannot be read gives null: the
// facilitator's own verify decides.
import { base64BytesOf } from "./base64-bytes.js";

// The SDK, the payment reader and the Horizon reader load on first use: this
// module is imported by a tool kit, and must not move their place in the boot.

export const LEDGER_SECONDS = 5;
const ANCHOR_TTL_MS = 60_000;
const ANCHOR_KEEP_MS = 10 * 60_000;

/** { earliest, latest } signatureExpirationLedger among the address-credential
 *  authorization entries of a Stellar payment's signed envelope, or null. */
export async function stellarAuthExpiryLedgersOf(payload) {
  try {
    const xdr = payload?.payload?.transaction;
    if (typeof xdr !== "string" || !xdr || xdr.length > 40_000) return null;
    const sdk = await import("@stellar/stellar-sdk");
    const { stellarAddressCredentialsOf } = await import("./stellar-confirm.js");
    // This server's one reader of an encoded transaction (base64BytesOf), as
    // the replay key reads it, so every spelling of one envelope reads one
    // expiry (stellar-sdk 17's own reader refuses a character outside the alphabet).
    const bytes = base64BytesOf(xdr);
    if (!bytes) return null;
    const env = sdk.xdr.TransactionEnvelope.fromXdr(bytes);
    const kind = env.type;
    const inner = kind === "envelopeTypeTxFeeBump" ? env.feeBump.tx.innerTx : null;
    const tx = kind === "envelopeTypeTx" ? env.v1.tx : inner?.type === "envelopeTypeTx" ? inner.v1.tx : null;
    let earliest = Infinity, latest = 0;
    for (const op of tx ? tx.operations : []) {
      if (op.body.type !== "invokeHostFunction") continue;
      for (const entry of op.body.invokeHostFunctionOp.auth) {
        const a = stellarAddressCredentialsOf(entry);
        if (!a) continue;
        const n = Number(a.signatureExpirationLedger);
        if (!Number.isSafeInteger(n) || n <= 0) continue;
        if (n > latest) latest = n;
        if (n < earliest) earliest = n;
      }
    }
    return latest > 0 ? { earliest, latest } : null;
  } catch { return null; }
}

let anchor = null, inFlight = null, triedAt = 0;
async function refreshAnchor(read) {
  try {
    const live = await import("./revenue-live.js");
    const { ok, json } = await (read || live.getJsonAcross)(live.STELLAR_HORIZON_URLS, "/ledgers?order=desc&limit=1", { timeoutMs: 3000 });
    const n = Number(json?._embedded?.records?.[0]?.sequence);
    if (ok && Number.isSafeInteger(n) && n > 0) anchor = { ledger: n, atMs: Date.now() };
  } catch { /* the caller reads what there is */ } finally { inFlight = null; }
}
/** The ledger now, estimated, or null. Waits for a read only with none kept. */
export async function currentLedgerEstimate({ read = null } = {}) {
  if (anchor && Date.now() - anchor.atMs > ANCHOR_KEEP_MS) anchor = null;
  if ((!anchor || Date.now() - anchor.atMs > ANCHOR_TTL_MS) && !inFlight && Date.now() - triedAt > ANCHOR_TTL_MS) { triedAt = Date.now(); inFlight = refreshAnchor(read); }
  if (!anchor && inFlight) await inFlight;
  return anchor ? anchor.ledger + Math.floor((Date.now() - anchor.atMs) / (LEDGER_SECONDS * 1000)) : null;
}
export function _resetLedgerAnchor() { anchor = null; inFlight = null; triedAt = 0; }

/** When a decoded x402 payload's Stellar payment expires (epoch ms), or null. */
export async function stellarPaymentExpiresAt(payload, { ledgerNow = currentLedgerEstimate, nowMs = Date.now() } = {}) {
  if (!String(payload?.accepted?.network || payload?.network || "").startsWith("stellar:")) return null;
  const life = await stellarAuthExpiryLedgersOf(payload);
  if (!life) return null;
  let now = null;
  try { now = await ledgerNow(); } catch { now = null; }
  return Number.isFinite(now) && now !== null ? nowMs + (life.earliest - now) * LEDGER_SECONDS * 1000 : null;
}
