// The mark an A2A task keeps of the credits key that paid for it, so only that
// key reads the task back: an HMAC under a key derived from the credits key
// itself, never the key or the hash the credits store finds a balance by.
import { createHmac } from "node:crypto";
import { canonicalJson } from "./body-digest.js";
/** The mark a paid task keeps of the message that paid for it, so the same
 *  message sent again reads the task back: HMACs keyed by the payment's own
 *  signature (or the credits key), which the task does not hold. One is over
 *  the payment, one over the input, so a message that names another input is
 *  another call. */
const secretOf = (pay) => (pay.payment ? canonicalJson(pay.payment) : String(pay.creditsKey));
const mark = (pay, what) => createHmac("sha256", secretOf(pay)).update(`a2a-paid-by:${what}`).digest("hex");
export const paidMarks = (pay, input) => ({ by: mark(pay, "payment"), input: mark(pay, canonicalJson(input ?? {})) });
export const creditsKeyDigest = (key) => createHmac("sha256", String(key)).update("a2a-task-owner").digest("hex");
