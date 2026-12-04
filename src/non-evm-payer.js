// The signer behind a non-EVM x402 payment (Solana, Algorand, Stellar), read
// from the signed transaction or payload itself.
//
// payerFromRequest (src/payer.js) is EVM only, because only EIP-3009 carries a
// signed `authorization.from`. A spend ceiling still needs a stable key for the
// other rails, and each of them names its signer inside what was signed:
//   - Solana: the authority of the TransferChecked instruction, the wallet
//     whose tokens move (src/svm-payer.js svmPaymentAuthority); only when the
//     transaction holds no such instruction, the first required signer that is
//     not the accept's fee payer;
//   - Algorand: the sender of the payment transaction at `paymentIndex` in the
//     signed group;
//   - Stellar: the `from` argument of the token `transfer` the transaction
//     invokes, whose authorization entry the payer must sign.
// A tool handler runs only after the facilitator verified the payment, so at
// that point these are the addresses that signed. The result is prefixed by
// rail (`svm:`, `avm:`, `stellar:`) and never case-folded: base58, Algorand
// base32 and Stellar strkeys are case-sensitive. Null on any shape mismatch;
// the caller falls back to its next key.
import { payerFromRequest, paymentHeaderOf } from "./payer.js";
import { svmPaymentAuthority, svmScreenAddresses, isSvmNetwork } from "./svm-payer.js";
import { base64BytesOf } from "./base64-bytes.js";
import { decodePaymentHeader } from "./payment-header.js";

function decodePayload(req) {
  const header = paymentHeaderOf(req);
  if (!header || header.length > 65536) return null;
  try { return decodePaymentHeader(header); } catch { return null; }
}

/** The network a decoded payload pays on (v2 `accepted.network`, v1 `network`). */
function networkOf(payload) {
  return String(payload?.accepted?.network || payload?.network || "");
}

/** Algorand: the sender of the signed payment transaction, or null. */
export async function avmSender(payload) {
  try {
    const group = payload?.payload?.paymentGroup;
    if (!Array.isArray(group) || group.length === 0 || group.length > 16) return null;
    const idx = Number.isInteger(payload?.payload?.paymentIndex) ? payload.payload.paymentIndex : 0;
    const raw = group[idx];
    if (typeof raw !== "string" || !raw) return null;
    const { default: algosdk } = await import("algosdk");
    // Only a SIGNED transaction names its signer; a sponsored fee txn is unsigned.
    const stx = algosdk.decodeSignedTransaction(new Uint8Array(Buffer.from(raw, "base64")));
    if (!stx?.sig && !stx?.msig && !stx?.lsig) return null;
    const s = stx.txn?.sender;
    const addr = s == null ? null : (typeof s === "string" ? s : s.toString());
    return typeof addr === "string" && /^[A-Z2-7]{58}$/.test(addr) ? addr : null;
  } catch { return null; }
}

/** Stellar: the `from` of the single invoked token transfer, or null. */
async function stellarFrom(payload) {
  try {
    const xdr = payload?.payload?.transaction;
    if (typeof xdr !== "string" || !xdr || xdr.length > 32768) return null;
    const sdk = await import("@stellar/stellar-sdk");
    // Decoded with Node's base64 reader (base64BytesOf), as stellar-sdk 16
    // decoded it; 17 refuses a string with characters outside the alphabet.
    const bytes = base64BytesOf(xdr);
    if (!bytes) return null;
    let tx = sdk.TransactionBuilder.fromXdr(sdk.xdr.TransactionEnvelope.fromXdr(bytes), sdk.Networks.PUBLIC);
    if (tx?.innerTransaction) tx = tx.innerTransaction;
    if (!tx?.operations || tx.operations.length !== 1) return null;
    const op = tx.operations[0];
    // stellar-sdk 17: the host function is an XDR union read by `.type`, its
    // arm and fields are properties (no `.switch()` or getter calls).
    if (op.type !== "invokeHostFunction" || op.func?.type !== "hostFunctionTypeInvokeContract") return null;
    const call = op.func.invokeContract;
    if (call.functionName.toString() !== "transfer") return null;
    const args = call.args;
    if (args.length !== 3) return null;
    const from = sdk.scValToNative(args[0]);
    return typeof from === "string" && /^[GC][A-Z2-7]{55}$/.test(from) ? from : null;
  } catch { return null; }
}

/**
 * A rail-prefixed signer key for a verified non-EVM x402 payment on this
 * request, or null (EVM, no payment, unreadable shape).
 * @returns {Promise<string|null>}
 */
export async function nonEvmPayerFromRequest(req) {
  const payload = decodePayload(req);
  if (!payload || typeof payload !== "object") return null;
  const network = networkOf(payload);
  // v2 names Solana by CAIP-2 (`solana:<genesis>`), v1 by name (`solana`).
  if (isSvmNetwork(network)) {
    const feePayer = payload?.accepted?.extra?.feePayer;
    // A transaction may carry more signers than the fee payer and the buyer, so
    // the signer order does not name the buyer; the transfer's authority does,
    // also when the transfer's other accounts sit in a lookup table.
    const svm = svmPaymentAuthority(payload, { feePayer });
    return svm ? `svm:${svm}` : null;
  }
  if (/^algorand:/.test(network)) {
    const a = await avmSender(payload);
    return a ? `avm:${a}` : null;
  }
  if (/^stellar:/.test(network)) {
    const s = await stellarFrom(payload);
    return s ? `stellar:${s}` : null;
  }
  return null;
}

// The signers the installed @solana/kit decodes from a transaction (what
// @x402/svm itself decodes before it verifies), minus the fee payer. Used by
// the screen only when the dependency-free reader cannot walk a transaction
// the facilitator could. Null when the kit cannot decode it either.
async function svmSignersByKit(tx, feePayer) {
  try {
    const bytes = base64BytesOf(tx);
    if (!bytes || bytes.length > 8192) return null;
    const kit = await import("@solana/kit");
    const signers = Object.keys(kit.getTransactionDecoder().decode(new Uint8Array(bytes)).signatures || {});
    if (!signers.length) return null;
    const fp = typeof feePayer === "string" && feePayer ? feePayer : null;
    return signers.filter((s, i) => (fp ? s !== fp : i !== 0));
  } catch { return null; }
}

/**
 * Every address the sanctions screen checks for a verified non-EVM x402
 * payment on this request, unprefixed, or null when nothing is readable (EVM,
 * no payment, an unreadable shape). Solana: every static transfer authority
 * and every required signer except the fee payer (svm-payer.js
 * svmScreenAddresses), or, for a transaction that reader cannot walk, the
 * signer list the installed kit decodes. Algorand and Stellar: their one
 * signer, as nonEvmPayerFromRequest reads it.
 * @returns {Promise<string[]|null>}
 */
export async function nonEvmScreenAddressesFromRequest(req) {
  const payload = decodePayload(req);
  if (!payload || typeof payload !== "object") return null;
  const network = networkOf(payload);
  if (isSvmNetwork(network)) {
    const feePayer = payload?.accepted?.extra?.feePayer;
    const listed = svmScreenAddresses(payload, { feePayer });
    if (listed) return listed;
    return svmSignersByKit(payload?.payload?.transaction ?? payload?.transaction, feePayer);
  }
  const key = await nonEvmPayerFromRequest(req);
  return key ? [key.replace(/^(avm|stellar):/, "")] : null;
}

/**
 * The wallet a verified payment proved, on any chain, or null: the signer of an
 * EVM authorization, the sender a Tempo gate proved (for a push transfer the one
 * the chain names, read beside the handler and waited for here), else the signer
 * of a Solana, Algorand or Stellar transaction. Never an IP or a credits key.
 * @returns {Promise<string|null>}
 */
export async function provenPayerOf(req) {
  if (!req || typeof req !== "object") return null;
  const own = (k) => (Object.hasOwn(req, k) ? req[k] : null);
  try {
    if (own("mppTempoCredential")) {
      await own("mppTempoLedgerPayerRead");
      return own("mppTempoLedgerPayer") || own("mppTempoSender") || null;
    }
    return payerFromRequest(req) || await nonEvmPayerFromRequest(req);
  } catch { return null; }
}
