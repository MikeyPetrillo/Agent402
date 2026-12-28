// What a payment that was already used is told (the catalog's replay guard in
// src/server.js, the /ref gate in src/referral-gate.js). The buyer may be here
// because the first answer was lost, so the way back to that answer comes
// first; a fresh signature is a second payment and comes last.
import { OWED_REPAID } from "./tempo-push-debts.js";
const HEAD = "Payment authorization already used. Each x402 payment authorization (nonce) is single-use.";
const KEYED = "If the first send carried an Idempotency-Key, send that same key with this same payment to read the answer";
const FRESH = "To buy another call, sign a fresh authorization: that is a new charge.";
/** @param {string} verdict "inflight" while the first call runs, else "consumed"
 *  `kept`: "payment" (the payment alone brings the answer back), "key" (only the
 *  Idempotency-Key sent with it does: a route whose answer is one payer's own
 *  data, or whose effect lasts), "file" (the route answers with a file, kept
 *  only under a key: a settled payment is public on chain) or "none" (a stream). `contact`: where to write. */
export function usedPaymentError(verdict, { minutes = 10, kept = "payment", contact = null } = {}) {
  if (verdict === "inflight") return `${HEAD} The call it paid for is still running. ${KEYED}, shortly; if it carried none, send that same request again. ${FRESH}`;
  const lost = `An answer whose connection broke while it was being sent is ${OWED_REPAID}${contact ? `: to ask about it, write to ${contact} with the payment's transaction` : ""}.`;
  if (kept === "none") return `${HEAD} The answer it paid for was a stream, and a stream is not kept, so it cannot be sent again.${contact ? ` If the answer did not reach you, write to ${contact} with the payment's transaction.` : ""} ${FRESH}`;
  if (kept === "file") return `${HEAD} ${KEYED}, within ${minutes} minutes of it and with nothing more to pay. This route answers with a file, and a file is kept only for a call that carried one: if yours did not, the file was not kept, and reading again is a new call. ${lost} ${FRESH}`;
  if (kept === "key") return `${HEAD} ${KEYED}, within ${minutes} minutes of it and with nothing more to pay. This route keeps an answer only for a request that carried one: if yours did not, the answer is not kept, and reading again is a new call. ${lost} ${FRESH}`;
  return `${HEAD} ${KEYED}. If it carried none, send that request again exactly as it was. Within ${minutes} minutes of the first send, a kept answer is returned with nothing more to pay. ${FRESH}`;
}
