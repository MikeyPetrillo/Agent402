// The x402 payment-identifier extension, from the buyer's side.
//
// A v2 seller may declare `extensions["payment-identifier"]` in its 402:
// `{ info: { required: boolean }, schema }`. The buyer answers by echoing the
// declaration with `info.id` set, a 16 to 128 character string of letters,
// digits, hyphens and underscores, inside the payment payload's own
// `extensions` (the SDK's appendPaymentIdentifierToExtensions). A seller that
// requires it answers a payload without one 400 before it verifies or settles,
// and a seller that honors it answers a resend of the same id from its first
// answer, so the id is the purchase's own key for recovery.
//
// One id per purchase: allocated once, before the payment is signed, carried
// inside the signed payload (so every resend of that payload carries the same
// id) and kept on the purchase's records. Never reused across purchases.
//
// What this buyer cannot satisfy it refuses before anything is signed: a
// required declaration in a shape the spec does not define, one on a v1
// challenge (a v1 payload has no extensions to carry it), or one whose schema
// cannot admit an id this buyer makes. An optional declaration it cannot
// satisfy is left exactly as the seller sent it, which is what it did before.
import { appendPaymentIdentifierToExtensions, generatePaymentId, isPaymentIdentifierExtension, isValidPaymentId, PAYMENT_IDENTIFIER } from "@x402/extensions/payment-identifier";

export { PAYMENT_IDENTIFIER };

/** A fresh id in the spec's format (the SDK's generator: "pay_" and 32 hex). */
export function newPaymentId() {
  return generatePaymentId();
}

// The length every id from newPaymentId has, for the seller schema's bounds.
const OUR_ID_LENGTH = newPaymentId().length;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// A declaration that says "required" in any spelling the spec does not use
// (a string, a number, the flag outside `info`): read as required, so an
// unreadable requirement is refused rather than paid into a certain 400.
function signalsRequired(ext) {
  if (!isObject(ext)) return false;
  if (ext.required === true || ext.required === "true") return true;
  if (!isObject(ext.info)) return false;
  const r = ext.info.required;
  return r !== undefined && r !== null && r !== false && r !== "false" && r !== 0;
}

// The schema's own bounds on the id, when it states them as numbers. A
// pattern is never compiled: it is seller text, and a regular expression from
// a seller is not run here.
function schemaAdmitsOurId(ext) {
  const id = isObject(ext?.schema) && isObject(ext.schema.properties) ? ext.schema.properties.id : null;
  if (!isObject(id)) return true;
  if (Number.isFinite(id.minLength) && id.minLength > OUR_ID_LENGTH) return false;
  if (Number.isFinite(id.maxLength) && id.maxLength < OUR_ID_LENGTH) return false;
  if (id.type !== undefined && id.type !== "string") return false;
  return true;
}

/**
 * What the 402 asks of this buyer.
 *   { kind: "absent" }                     no declaration: the payload is unchanged
 *   { kind: "ignored" }                    an optional declaration this buyer cannot fill: unchanged
 *   { kind: "attach", required }           attach one fresh id
 *   { kind: "unsupported", reason }        required and unfillable: refuse before signing
 */
export function paymentIdentifierPlan(paymentRequired) {
  const exts = paymentRequired?.extensions;
  if (!isObject(exts) || !Object.hasOwn(exts, PAYMENT_IDENTIFIER)) return { kind: "absent" };
  const ext = exts[PAYMENT_IDENTIFIER];
  const wellFormed = isPaymentIdentifierExtension(ext);
  const required = wellFormed ? ext.info.required === true : signalsRequired(ext);
  const refuse = (reason) => (required ? { kind: "unsupported", reason } : { kind: "ignored" });
  if (!wellFormed) return refuse("the declaration is not the shape the extension defines ({ info: { required: boolean } })");
  if (Number(paymentRequired?.x402Version) !== 2) return refuse("the challenge is x402 v1, whose payment payload carries no extensions");
  if (!schemaAdmitsOurId(ext)) return refuse("the declared schema does not admit a payment id in the extension's format");
  return { kind: "attach", required };
}

/**
 * The challenge with `id` attached, for the signer. A copy: the parsed 402
 * itself is not changed, and nothing else in it is touched.
 */
export function withPaymentIdentifier(paymentRequired, id) {
  if (!isValidPaymentId(id)) throw new Error("payment id is not in the extension's format");
  const ext = paymentRequired.extensions[PAYMENT_IDENTIFIER];
  const extensions = { ...paymentRequired.extensions, [PAYMENT_IDENTIFIER]: { ...ext, info: { ...ext.info } } };
  appendPaymentIdentifierToExtensions(extensions, id);
  return { ...paymentRequired, extensions };
}

/** The id a built payload carries, or null. */
export function paymentIdentifierOf(payload) {
  const id = payload?.extensions?.[PAYMENT_IDENTIFIER]?.info?.id;
  return typeof id === "string" ? id : null;
}
