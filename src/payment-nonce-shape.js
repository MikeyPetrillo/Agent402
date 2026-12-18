// The one shape each rail's signed nonce must have before a payment is
// verified, so a payment's replay identity (src/replay-guard.js, src/payer.js)
// never depends on what a facilitator checks. Import-free.
//
//   EIP-3009 (`payload.authorization.nonce`, the x402 exact scheme on EVM and
//   the MPP evm wire): 32 bytes as 0x hex, exactly 66 characters. The token
//   contract takes a bytes32; any other spelling (a space, a shorter or longer
//   value, no 0x) is refused before verify, uncharged.
//   Permit2 (`payload.permit2Authorization.nonce`, the upto scheme): a
//   uint256 written in decimal, at most 78 digits. Leading zeros are taken
//   (the signature covers the number, not its spelling), and every identity
//   reads the number in one spelling (canonicalNonce, src/payment-header.js).
//   Solana, Algorand and Stellar carry no separate nonce: their identity is
//   the signed transaction the chain consumes, and nothing is read here.
//
// The identity is read in one canonical form: a 32-byte hex nonce in lower
// case. scripts/test-payment-nonce-shape.js holds both readers to it.

const EIP3009_NONCE = /^0x[0-9a-fA-F]{64}$/;
const PERMIT2_NONCE = /^[0-9]{1,78}$/;
const UINT256_MAX = (1n << 256n) - 1n;

/** The canonical EIP-3009 nonce (lower-case 0x hex), or null when it is not
 *  32 bytes of hex exactly as written. */
export function canonicalEip3009Nonce(nonce) {
  return typeof nonce === "string" && EIP3009_NONCE.test(nonce) ? nonce.toLowerCase() : null;
}

/** Whether a Permit2 nonce is a uint256 in decimal as written. */
export function isPermit2Nonce(nonce) {
  if (typeof nonce !== "string" || !PERMIT2_NONCE.test(nonce)) return false;
  try { return BigInt(nonce) <= UINT256_MAX; } catch { return false; }
}

/** Null when the payment's nonce has its rail's shape (or it carries none),
 *  else the field that does not. A payment on another rail reads null. */
export function paymentNonceShapeRefusal(paymentPayload) {
  const inner = paymentPayload?.payload;
  if (!inner || typeof inner !== "object") return null;
  const p2 = inner.permit2Authorization;
  if (p2 != null) {
    if (typeof p2 !== "object") return "permit2Authorization";
    return isPermit2Nonce(p2.nonce) ? null : "permit2Authorization.nonce";
  }
  const a = inner.authorization;
  if (a == null) return null;
  if (typeof a !== "object") return "authorization";
  // Only an EIP-3009 authorization carries this nonce; a block with no nonce
  // field is left to the scheme's own verify.
  if (!Object.hasOwn(a, "nonce")) return null;
  return canonicalEip3009Nonce(a.nonce) ? null : "authorization.nonce";
}

export const NONCE_SHAPE_REASON = "invalid_payment_nonce";
