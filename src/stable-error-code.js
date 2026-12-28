// One stable, machine-readable code per tool error answer, so a caller (a
// reseller's integration above all) can branch on a word that never changes
// instead of on message text, which may. The code is read from the answer's
// final HTTP status; the table is part of the wholesale contract
// (src/wholesale.js publishes it, scripts/test-wholesale.js pins it): a code
// is only ever added, never renamed or removed. A meaning says what the
// status means, never whether the call was charged: that depends on the rail
// (a Tempo push transfer is final before the call runs), so the contract says
// it once, rail by rail, beside a link to the refund terms (src/wholesale.js).
//
// A 402 carries no code: the payment-required answer follows the x402 and
// MPP wire formats, which this server does not add to. Its row stays in the
// table (within v1 a code is never removed), marked `carried: false`; every
// other row reads `carried: true`.
// Where errorCode rides is said once, in ERROR_CODE_SCOPE and
// ERROR_CODE_NOT_CARRIED (the wholesale JSON, /wholesale and the changelog
// read the same words), and scripts/test-wholesale.js probes every kind of
// answer each sentence names on a booted server.

/** The answers that carry errorCode. */
export const ERROR_CODE_SCOPE = "Every error answer a tool's route writes, other than a 402, carries errorCode beside the message: an input refused before payment, a body the server cannot read (400) or that is over its size limit (413), a run that ended in an error, a retired route (410), a tool that is paused or switched off (503), and a tool whose route is not served on this server at all, which answers 404 as any unknown path under /api does.";
/** The answers that carry none. */
export const ERROR_CODE_NOT_CARRIED = "A 402 is the payment-required answer: it follows the x402 and MPP wire formats and carries no errorCode. Some refusals from the payment and request checks in front of a tool's route carry none either: a payment already used, a rate limit on unpaid or free calls.";

export const ERROR_CODES = Object.freeze([
  { status: 400, code: "invalid_input", meaning: "The input is missing a field, has a wrong type or is out of range; the message names the field. Fix the input.", retry: "fix-input", carried: true },
  { status: 402, code: "payment_required", meaning: "No payment, or a payment that was refused; the body is the payment challenge in the x402 and MPP wire formats, which carries no errorCode.", retry: "pay", carried: false },
  { status: 404, code: "not_found", meaning: "The thing the input names does not exist at the source.", retry: "fix-input", carried: true },
  { status: 409, code: "conflict", meaning: "The request conflicts with the state of what it acts on; the message says what.", retry: "fix-input", carried: true },
  { status: 410, code: "retired", meaning: "The route is retired; the body names its replacement.", retry: "use-replacement", carried: true },
  { status: 413, code: "input_too_large", meaning: "The input is over a size limit the body names.", retry: "fix-input", carried: true },
  { status: 415, code: "unsupported_media_type", meaning: "The body's content type is not one the route reads.", retry: "fix-input", carried: true },
  { status: 422, code: "input_not_resolvable", meaning: "The input is well formed but the source cannot resolve it (an unknown ticker, coin or place).", retry: "fix-input", carried: true },
  // Read from the answer's pageStatus, not its status alone (stableErrorCode).
  { status: 422, code: "blocked", meaning: "The site the input names refused to serve the page (HTTP 401 or 403, a bot check or its robots.txt): pageStatus is blocked and blockedReason names which. Sending the same request again will not help; read that page another way.", retry: "do-not-retry", carried: true, when: "pageStatus blocked" },
  { status: 429, code: "rate_limited", meaning: "Too many requests; wait the Retry-After seconds.", retry: "after-retry-after", carried: true },
  { status: 499, code: "client_closed", meaning: "The caller closed the connection before the answer.", retry: "same-request", carried: true },
  { status: 500, code: "internal_error", meaning: "A fault in our code.", retry: "later", carried: true },
  { status: 502, code: "upstream_error", meaning: "The data source answered with an error or an unreadable answer.", retry: "later", carried: true },
  { status: 503, code: "unavailable", meaning: "The tool or its source is unavailable for now.", retry: "after-retry-after", carried: true },
  { status: 504, code: "timeout", meaning: "The source did not answer in time.", retry: "later", carried: true },
]);

const BY_STATUS = new Map(ERROR_CODES.filter((e) => e.carried && !e.when).map((e) => [e.status, e.code]));

/** The stable code for an error answer's final status: the exact status's
 *  code, else the class fallback (other 4xx invalid_input, other 5xx
 *  internal_error). Null under 400, and null for a 402 (the payment-required
 *  answer carries no code). One exception read from the answer's own fields
 *  (`fields`, the error or its JSON body): a 4xx that names a page the site
 *  blocked (pageStatus blocked) reads blocked. */
export function stableErrorCode(status, fields = null) {
  const s = Number(status);
  if (!Number.isInteger(s) || s < 400 || s === 402) return null;
  if (s < 500 && fields?.pageStatus === "blocked") return "blocked";
  if (BY_STATUS.has(s)) return BY_STATUS.get(s);
  return s >= 500 ? "internal_error" : "invalid_input";
}

/** `{ errorCode }` for spreading into an error answer (empty under 400 and for a 402). */
export function errorCodeField(status, fields = null) {
  const code = stableErrorCode(status, fields);
  return code ? { errorCode: code } : {};
}

// The one shape of an error answer. `error` and `errorCode` are on every
// answer the scope sentence names; `hint` and `charged` are added where they
// are true, and no answer loses a field it already had.
//   error      the message: a sentence on a tool's route, a short word
//              (bad-request, not-found) on a request no tool read
//   errorCode  the stable code from ERROR_CODES
//   hint       what to send instead, when there is one thing to say
//   charged    false on a refusal made before any payment was read (a body
//              that cannot be parsed, an input refused before the 402, a
//              wrong method, a key that is not one), and on a run that failed
//              under a wallet or credits payment this server had not taken
//              (src/not-charged.js). Absent where the money may have moved.
/** The shape, as the wholesale contract publishes it. */
export const ERROR_ANSWER_SHAPE = Object.freeze({
  error: "The message: a sentence on a tool's route, a short word (bad-request, not-found) on a request no tool read.",
  errorCode: "The stable code from the table.",
  hint: "What to send instead, when there is one thing to say.",
  charged: "false on a refusal made before any payment was read: a body that cannot be parsed, an input refused before the 402, a wrong method, a key that is not one. Also false on a run that failed under a wallet or credits payment that was not taken. true on a run that failed after its payment was taken. Absent where it is not known: there the payment rail decides, as the charging sentence says.",
});
/** `{ charged: false }` for a refusal made before any payment was read. A
 *  payment that is final before the request (`finalBefore`: a Tempo push
 *  transfer, a Lightning proof) leaves the field out: its own gate says what
 *  happened to the money. */
export function notChargedUnread(finalBefore = false) {
  return finalBefore ? {} : { charged: false };
}
