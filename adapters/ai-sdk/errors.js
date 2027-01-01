// The error family of the Agent402 buyer packages: one base class, one stable
// `code` per kind of failure.
//
// A caller catches the family with `e instanceof Agent402Error` and branches
// on `e.code` without reading the message. Every error carries `code`,
// `status` (the HTTP status, null when no server answered), `reason` (the
// server's own reason word such as "insufficient-funds", else null) and
// `body` (the server's parsed answer, else null).
//
// This file has no imports and is shipped as an identical copy by each
// adapter that does not depend on agent402-client (scripts/test-client-errors.js
// holds the copies equal). `instanceof` reads a mark the constructor leaves
// on the error, so an error made by one copy is an instance of the same-named
// class of another copy.

/** The `code` of a paid call made with no way to pay set up. */
export const PAYMENT_SETUP_REQUIRED = "PAYMENT_SETUP_REQUIRED";
/** The older name of the same constant. It equals PAYMENT_SETUP_REQUIRED, so
 *  `e.code === WALLET_REQUIRED` still holds. The older code string itself,
 *  "WALLET_REQUIRED", is on the error as `legacyCode`. */
export const WALLET_REQUIRED = PAYMENT_SETUP_REQUIRED;
const LEGACY_WALLET_REQUIRED = "WALLET_REQUIRED";

/** The `code` of each named error, by class name. */
export const ERROR_CODES = Object.freeze({
  WalletRequiredError: PAYMENT_SETUP_REQUIRED,
  SpendingLimitError: "SPENDING_LIMIT",
  PaymentRedirectError: "PAYMENT_REDIRECT",
  ResponseTooLargeError: "RESPONSE_TOO_LARGE",
  OutputValidationError: "OUTPUT_VALIDATION",
  GatewayPendingError: "GATEWAY_PENDING",
  RequestTimeoutError: "REQUEST_TIMEOUT",
  AsyncJobPendingError: "ASYNC_JOB_PENDING",
  InsufficientFundsError: "INSUFFICIENT_FUNDS",
  PaymentRefusedError: "PAYMENT_REFUSED",
  BadInputError: "BAD_INPUT",
  UnknownToolError: "UNKNOWN_TOOL",
  RateLimitedError: "RATE_LIMITED",
  ServerError: "SERVER_ERROR",
  RequestFailedError: "REQUEST_FAILED",
  NetworkError: "NETWORK_ERROR",
  CallFailedError: "CALL_FAILED",
});

const KINDS = Symbol.for("agent402.error.kinds");

export class Agent402Error extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "Agent402Error";
    // The class names this error is an instance of, for instanceof across
    // two copies of this file (not enumerable: never in a JSON form).
    const kinds = [];
    for (let c = new.target; typeof c === "function" && c !== Error && c.name; c = Object.getPrototypeOf(c)) kinds.push(c.name);
    Object.defineProperty(this, KINDS, { value: Object.freeze(kinds), enumerable: false });
    this.status = null;
    this.reason = null;
    this.body = null;
  }
  static [Symbol.hasInstance](value) {
    if (Function.prototype[Symbol.hasInstance].call(this, value)) return true;
    const kinds = value != null && typeof value === "object" ? value[KINDS] : null;
    return Array.isArray(kinds) && typeof this.name === "string" && this.name !== "" && kinds.includes(this.name);
  }
}

const WALLET_WAYS = "{ x402Client } (the @x402/core client, beside the @x402/fetch payment fetch that wraps it, for x402) and/or { mppClient } (an mppx client, for MPP), which pay under the spending caps";
const PAYMENT_SETUP_HINT = `construct with { creditsKey }, or set AGENT402_CREDITS_KEY (a prepaid credits key, bought by card where the service sells them, no wallet), or pay from a wallet with ${WALLET_WAYS}`;
const WALLET_ONLY_HINT = `this tool takes a wallet payment, not a credits key; construct with ${WALLET_WAYS}`;

/** A paid tool was called with no way to pay: no `creditsKey` and no `fetch`
 *  that pays over x402 or MPP. Nothing was signed or paid.
 *  `code` is "PAYMENT_SETUP_REQUIRED", so a caller can branch without reading
 *  the text. A credits key, bought by card, is one way to pay; a wallet is the
 *  other. `legacyCode` is "WALLET_REQUIRED", the code of earlier versions. */
export class WalletRequiredError extends Agent402Error {
  constructor(slug, message = `call "${slug}" needs payment: HTTP 402 - paid tool; ${PAYMENT_SETUP_HINT}`, { body = null } = {}) {
    super(message);
    this.name = "WalletRequiredError";
    this.code = ERROR_CODES.WalletRequiredError;
    // Not enumerable: the older word is for code that still reads it, and
    // stays out of a JSON form or a log line.
    Object.defineProperty(this, "legacyCode", { value: LEGACY_WALLET_REQUIRED, writable: true, configurable: true, enumerable: false });
    this.slug = slug;
    this.status = 402;
    this.paid = false;
    this.body = body;
  }
}
WalletRequiredError.HINT = PAYMENT_SETUP_HINT;
/** The default message with the page that sells credits on `baseUrl` named. */
WalletRequiredError.messageFor = (slug, baseUrl) => `call "${slug}" needs payment: HTTP 402 - paid tool; ${PAYMENT_SETUP_HINT.replace("bought by card where the service sells them, no wallet", `bought by card at ${String(baseUrl).replace(/\/$/, "")}/credits where they are on sale, no wallet`)}`;
WalletRequiredError.WALLET_ONLY_HINT = WALLET_ONLY_HINT;
/** The same class under a name that says nothing of a wallet: a credits key, bought by card, is a way to pay too.
 *  `instanceof` holds for both names, and `e.name` stays "WalletRequiredError". */
export const PaymentSetupRequiredError = WalletRequiredError;

/** A paid call would break a spending cap, or cannot be held to one. Refused
 *  before any payment is signed unless `paid` says "unknown". */
export class SpendingLimitError extends Agent402Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "SpendingLimitError";
    Object.assign(this, details);
    this.code = ERROR_CODES.SpendingLimitError;
    if (this.status === undefined) this.status = null;
    if (this.reason === undefined) this.reason = null;
    if (this.body === undefined) this.body = null;
    if (this.paid === undefined) this.paid = false;
  }
}

/** No tool has this slug in the catalog that was read. Nothing was sent.
 *  `findTool` names the search tool the model was given beside the one that
 *  was called, when there is one: nextStep then points to it. */
export class UnknownToolError extends Agent402Error {
  constructor(slug, message = `unknown tool "${slug}" - use client.find(task) to discover one`, { findTool } = {}) {
    super(message);
    this.name = "UnknownToolError";
    this.code = ERROR_CODES.UnknownToolError;
    this.slug = slug;
    this.status = 404;
    this.paid = false;
    if (findTool) this.findTool = findTool;
  }
}

/** The server answered a request with an error status. `status` is that
 *  status, `body` its parsed answer (null when it was not JSON), `reason` the
 *  body's reason word (`reason`, else `errorCode`), `retry` its retry word and
 *  `retryAfterSeconds` its wait, when it named them. `paid` is false when
 *  nothing was paid, "unknown" when a payment was sent and its outcome is not
 *  known, and true when the server says it was charged. The subclasses name
 *  the kinds a caller branches on; this class is the rest. */
export class RequestFailedError extends Agent402Error {
  constructor(message, { status = null, slug = null, body = null, reason, paid = false, retryAfterSeconds = null, ...rest } = {}) {
    super(message);
    this.name = "RequestFailedError";
    this.code = ERROR_CODES.RequestFailedError;
    this.status = status;
    this.slug = slug;
    this.paid = paid;
    this.body = body;
    const b = body && typeof body === "object" ? body : null;
    this.reason = reason !== undefined ? reason : wordOf(b?.reason) ?? wordOf(b?.errorCode);
    this.retry = wordOf(b?.retry);
    this.retryAfterSeconds = Number.isFinite(Number(retryAfterSeconds)) && retryAfterSeconds != null ? Number(retryAfterSeconds)
      : Number.isFinite(Number(b?.retryAfterSeconds)) && b?.retryAfterSeconds != null ? Number(b.retryAfterSeconds) : null;
    Object.assign(this, rest);
  }
}
const wordOf = (v) => (typeof v === "string" && v !== "" && v.length <= 200 ? v : null);

/** A payment was refused because the paying wallet (or its Circle Gateway
 *  deposit) holds too little, or has no account for the asset. HTTP 402 with
 *  reason "insufficient-funds" or "no-token-account", or one that gives no
 *  such reason and says the funds or balance are insufficient. `needs` is the
 *  server's own statement of the network, asset and amount, when it sent one. */
export class InsufficientFundsError extends RequestFailedError {
  constructor(message, fields = {}) {
    super(message, fields);
    this.name = "InsufficientFundsError";
    this.code = ERROR_CODES.InsufficientFundsError;
    const b = this.body && typeof this.body === "object" ? this.body : null;
    this.needs = b && b.needs && typeof b.needs === "object" ? b.needs : null;
  }
}
/** Any other HTTP 402 answered to a request that could pay: the payment was
 *  refused, or none this client can make was accepted. */
export class PaymentRefusedError extends RequestFailedError {
  constructor(message, fields = {}) { super(message, fields); this.name = "PaymentRefusedError"; this.code = ERROR_CODES.PaymentRefusedError; }
}
/** The server refused the input: HTTP 400, 413, 414, 415 or 422. */
export class BadInputError extends RequestFailedError {
  constructor(message, fields = {}) { super(message, fields); this.name = "BadInputError"; this.code = ERROR_CODES.BadInputError; }
}
/** HTTP 429: too many requests. `retryAfterSeconds` says how long to wait. */
export class RateLimitedError extends RequestFailedError {
  constructor(message, fields = {}) { super(message, fields); this.name = "RateLimitedError"; this.code = ERROR_CODES.RateLimitedError; }
}
/** HTTP 500 and above: the server, or a source it reads, failed. */
export class ServerError extends RequestFailedError {
  constructor(message, fields = {}) { super(message, fields); this.name = "ServerError"; this.code = ERROR_CODES.ServerError; }
}

/** No server answer arrived: the connection failed, was reset or could not be
 *  made. `cause` is the runtime's own error. */
export class NetworkError extends Agent402Error {
  constructor(message, { cause, slug = null, ...rest } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "NetworkError";
    this.code = ERROR_CODES.NetworkError;
    this.slug = slug;
    this.paid = false;
    Object.assign(this, rest);
  }
}
/** A call failed in this process with an error that is none of the above (a
 *  signer that threw, a wrapper that refused a quote). `cause` is that error;
 *  its message is kept. */
export class CallFailedError extends Agent402Error {
  constructor(message, { cause, slug = null, ...rest } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "CallFailedError";
    this.code = ERROR_CODES.CallFailedError;
    this.slug = slug;
    this.paid = false;
    Object.assign(this, rest);
  }
}

/** The reasons a 402 gives for a wallet that cannot cover the price. */
export const FUNDING_REASONS = Object.freeze(["insufficient-funds", "no-token-account"]);

const SHORT_FUNDS = /(?:^|[^a-z])insufficient[_ -](?:funds|balance)(?![a-z])|exceeds[_ ](?:the[_ ])?balance/i;
/** True for a 402 that says the paying wallet holds too little: its reason
 *  word, or, where it gives none, its own sentence (or `said`, the sentence of
 *  its PAYMENT-REQUIRED header). It names the error; whether an amount stays
 *  held is decided on FUNDING_REASONS alone. */
function saysShortFunds(body, said) {
  const b = body && typeof body === "object" ? body : {};
  if (typeof b.reason === "string" && b.reason !== "") return FUNDING_REASONS.includes(b.reason) || SHORT_FUNDS.test(b.reason);
  return [b.error, b.errorReason, b.invalidReason, b.message, b.detail, b.hint, said].some((v) => typeof v === "string" && SHORT_FUNDS.test(v));
}

/** The class a server's error answer is thrown as, from its status and body
 *  (and `said`, the words of a 402 whose body carries none). */
export function errorClassFor(status, body = null, said = null) {
  const s = Number(status);
  if (s === 402) return saysShortFunds(body, said) ? InsufficientFundsError : PaymentRefusedError;
  if (s === 400 || s === 413 || s === 414 || s === 415 || s === 422) return BadInputError;
  if (s === 429) return RateLimitedError;
  if (s >= 500) return ServerError;
  return RequestFailedError;
}

/** The error for a server's error answer: `errorClassFor(status, body)` built
 *  with the message and fields given (`said` only picks the class). */
export function errorOfAnswer(message, { said = null, ...fields } = {}) {
  const Class = errorClassFor(fields.status, fields.body, said);
  return new Class(message, fields);
}

const fetchFailureCodeOf = (e) => {
  for (let c = e, n = 0; c && typeof c === "object" && n < 5; c = c.cause, n++) if (typeof c.code === "string" && /^(E[A-Z0-9_]+|UND_ERR_[A-Z_]+)$/.test(c.code)) return c.code;
  return null;
};
/** True for an error the runtime's fetch throws when no answer arrived. */
export function isNetworkFailure(e) {
  if (!e || typeof e !== "object") return false;
  if (e.name === "AbortError") return false;
  return (e instanceof TypeError && /^(fetch failed|failed to fetch|load failed|terminated|networkerror)/i.test(String(e.message))) || fetchFailureCodeOf(e) != null;
}

// A sentence that says so outright. One that hedges (a condition, a refund, a
// settlement) is not read as proof: when unsure, the amount stays held.
const NOT_CHARGED = /(?:^|[.;:!?,]\s+|\band\s+)nothing was charged(?: for this call)?(?=[.;,!]|\s*$)/i; // read on a failed credits answer
const HEDGED = /\b(?:if|unless|otherwise|unknown|unconfirmed|may|might|could|owed|refund(?:ed)?|settled|pending)\b/i;
/** True when a failed answer states that nothing was charged: `charged: false`,
 *  or, where it carries no `charged` field, a plain sentence in its `error`,
 *  `message`, `detail` or `hint`. Anything else is false. */
export function saysNotCharged(body) {
  if (!body || typeof body !== "object") return false;
  if (body.charged !== undefined) return body.charged === false;
  const words = [body.error, body.message, body.detail, body.hint].filter((v) => typeof v === "string");
  return words.some((v) => NOT_CHARGED.test(v)) && !words.some((v) => HEDGED.test(v));
}

/** The words of an answer that says the call was charged once and its answer
 *  is not held any more: its error with what to do about it. Null otherwise. */
export function answerGoneWords(body) {
  if (!body || typeof body !== "object" || body.charged !== true || body.reason !== "consumed" || typeof body.hint !== "string") return null;
  return `${typeof body.error === "string" ? `${body.error}: ` : ""}${body.hint}`.slice(0, 900);
}

const HOST = Symbol.for("agent402.error.host");
/** Note on a network failure which host the request was sent to, so the error
 *  it becomes can name it. Returns the error. */
export function noteHost(e, url) {
  if (!isNetworkFailure(e)) return e;
  try { if (e[HOST] === undefined) Object.defineProperty(e, HOST, { value: new URL(String(url?.url ?? url)).host, enumerable: false, configurable: true }); } catch { /* the error keeps what it says */ }
  return e;
}
const hostOfFailure = (e) => {
  if (typeof e?.[HOST] === "string") return e[HOST];
  for (let c = e, n = 0; c && typeof c === "object" && n < 5; c = c.cause, n++) {
    if (typeof c.hostname === "string") return c.hostname;
    if (typeof c.address === "string") return c.port ? `${c.address}:${c.port}` : c.address;
  }
  return null;
};
/** What to do about a paid call whose answer did not arrive: until when the
 *  same call made again collects it without a second charge. `until` is an ISO
 *  time; `credits` when a credits key was sent, not a signed payment; `opaque`
 *  when a payment fetch paid, whose payment cannot be sent again as it was. */
export function repeatNote(until, { credits = false, opaque = false } = {}) {
  if (opaque) return `The call went out through your payment fetch and the answer did not arrive, so whether it paid is not known. Repeat the same call before ${until}: it carries the same Idempotency-Key, so an answer already paid for with a plain wallet's USDC signature on an EVM network is returned and not charged again. On another network your payment fetch may pay a second time: check the wallet first.`;
  return credits
    ? `The credits key was sent and the answer did not arrive, so whether it was charged is not known. Repeating the same call is safe until ${until}: it is charged once at most, and an answer already paid for is returned if it was kept.`
    : `A payment was sent and the answer did not arrive, so whether it was taken is not known. Repeating the same call is safe until ${until}: it sends the same payment, never a second one, and an answer already paid for is returned if it was kept.`;
}
/** `text` without its closing full stop (or colon, with `colon`) and the
 *  white space after it; any other text is returned as it is. Read from the
 *  end one character at a time, so a long run of spaces costs its length and
 *  no more. White space is what a pattern's \s names. */
const isSpaceCode = (c) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
function withoutClosingStop(text, colon = false) {
  let end = text.length;
  while (end > 0 && isSpaceCode(text.charCodeAt(end - 1))) end--;
  const last = end > 0 ? text.charCodeAt(end - 1) : -1;
  return last === 46 || (colon && last === 58) ? text.slice(0, end - 1) : text;
}
/** The message of a network failure: the runtime's words, the host tried, its
 *  code, and that nothing was paid when no payment left (`unpaid`). */
function networkMessage(message, e, unpaid) {
  const host = hostOfFailure(e), code = fetchFailureCodeOf(e);
  const parts = [host && !message.includes(host) ? `no answer from ${host}` : "", code && !message.includes(code) ? `(${code})` : ""].filter(Boolean).join(" ");
  const said = parts ? `${withoutClosingStop(message, true)}${host && !message.includes(host) ? ": " : " "}${parts}` : message;
  if (e?.paid === "unknown" && typeof e.repeatUntil === "string") return `${withoutClosingStop(said)}. ${repeatNote(e.repeatUntil, { credits: e.repeatCredits === true, opaque: e.repeatOpaque === true })}`;
  return unpaid ? `${withoutClosingStop(said)}. No payment was sent, so nothing was paid.` : said;
}

/** Any thrown value as a member of the family. An Agent402Error is returned
 *  as it is. A TypeError that is not a network failure (a wrong argument) is
 *  returned as it is too. Anything else is wrapped: a network failure as
 *  NetworkError, the rest as CallFailedError, with the same message, the
 *  original as `cause`, and its own fields (`status`, `paid`, `heldUsd`)
 *  copied; a wrapped error that carries an HTTP `status` takes the class of
 *  that status. A network failure names the host tried (noteHost); with
 *  `unpaid` (the caller knows no payment left) it says nothing was paid. */
export function agent402ErrorOf(e, { slug = null, unpaid = false } = {}) {
  if (e instanceof Agent402Error) return e;
  const isError = e instanceof Error;
  const message = isError ? e.message : `call failed: ${typeof e === "string" ? e : "a value that is not an Error was thrown"}`;
  const own = {};
  if (isError) for (const k of Object.keys(e)) if (!["name", "message", "stack", "code", "cause", "repeatCredits", "repeatOpaque"].includes(k)) own[k] = e[k];
  // A reader shared with packages that carry no copy of this file names an
  // answer it would not read by its code alone: the same code, in the family.
  if (isError && e.code === ERROR_CODES.ResponseTooLargeError) {
    const err = new Agent402Error(message, { cause: e });
    Object.assign(err, own, { name: "ResponseTooLargeError", code: ERROR_CODES.ResponseTooLargeError, status: Number.isInteger(e.status) ? e.status : null });
    if (slug != null && err.slug == null) err.slug = slug;
    if (e.stack) err.stack = e.stack;
    return err;
  }
  if (isError && Number.isInteger(e.status) && e.status >= 400) {
    const body = e.body && typeof e.body === "object" ? e.body : null;
    const err = errorOfAnswer(message, { slug, ...own, status: e.status, body, paid: e.paid === undefined ? false : e.paid });
    if (e.body != null && body == null) err.body = e.body;
    err.cause = e;
    if (e.stack) err.stack = e.stack;
    return err;
  }
  if (isNetworkFailure(e)) {
    const err = new NetworkError(networkMessage(message, e, unpaid && (e.paid === undefined || e.paid === false)), { cause: e, slug, ...own });
    if (e.paid !== undefined) err.paid = e.paid;
    return err;
  }
  if (e instanceof TypeError || e instanceof RangeError) return e;
  const err = new CallFailedError(message, { cause: e, slug, ...own });
  if (isError && e.paid !== undefined) err.paid = e.paid;
  if (isError && typeof e.code === "string") err.causeCode = e.code;
  return err;
}

const NEXT_STEP = Object.freeze({
  INSUFFICIENT_FUNDS: "The paying wallet does not hold enough to pay for this tool. Do not call it again until the wallet is funded. Use a tool that runs free, or tell the user the wallet needs funds.",
  [PAYMENT_SETUP_REQUIRED]: "This tool is paid and no way to pay is set up: a credits key (bought by card) or a wallet. Use a tool that runs free, or tell the user to set up payment.",
  BAD_INPUT: "The input was refused. Read the message, correct the parameters and call again.",
  UNKNOWN_TOOL: "No tool has this name. Call one of the tools you were given, by its exact name.",
  SPENDING_LIMIT: "A spending cap refused this call before anything was paid. Do not call it again unless the cap is raised; tell the user which cap refused it.",
  RATE_LIMITED: "Too many requests. Wait for retryAfterSeconds, then call again.",
  SERVER_ERROR: "The server failed on this call. Call it once more; if it fails again, go on without it and say so.",
  ASYNC_JOB_PENDING: "The run was started and is still going. Call the same tool again later with exactly the same input: that collects this run and does not pay for another. Do not change the input.",
  REQUEST_TIMEOUT: "The call took too long. Call it once more; if it fails again, go on without it and say so.",
  NETWORK_ERROR: "No answer arrived. Call it once more; if it fails again, go on without it and say so.",
  PAYMENT_REFUSED: "The payment was refused. First check that the paying wallet holds enough of the asset, on the network it pays on. Read the message; do not call again with the same payment.",
});

/** What to do about a slug the catalog does not have, where the model holds a search tool. */
const findNextStep = (err, code) => (code === "UNKNOWN_TOOL" && typeof err?.findTool === "string" && err.findTool ? `No tool has this slug. Search for one with ${err.findTool}, then call it by the slug it returns.` : null);

/** The reasons a paid tool gives for taking a wallet payment only. */
const WALLET_ONLY_REASONS = Object.freeze(["identity-bound", "third-party-purchase", "not-priced"]);
/** The reasons a credits key itself is refused: adding credits fixes none of them. */
const BAD_KEY_REASONS = Object.freeze(["unknown", "malformed", "disabled", "frozen"]);
/** The message of a 402 answered to a credits key, and the balance page to
 *  name beside it (null where it would not help). Topping up is named only
 *  for a balance that is too low. */
export function creditsRefusal(slug, body, baseUrl) {
  const b = body && typeof body === "object" ? body : {};
  const said = typeof b.error === "string" && b.error ? b.error.slice(0, 500) : "payment required";
  if (WALLET_ONLY_REASONS.includes(b.reason)) return { message: `call "${slug}" takes a wallet payment, not a credits key: ${said}`, page: null };
  const badKey = BAD_KEY_REASONS.includes(b.reason);
  const short = !badKey && (b.reason === "insufficient" || b.reason == null);
  const page = b.topup === null ? null : `${String(baseUrl).replace(/\/$/, "")}/credits/account`;
  // One address in a refusal: the balance page, where a person signs in and adds credits.
  const topup = !short ? "" : page ? `; add credits at ${page}` : typeof b.topupNote === "string" ? `; ${b.topupNote.slice(0, 300)}` : "";
  return {
    message: `call "${slug}" refused by credits: ${said}${!badKey && b.balanceUsd != null ? ` (balance $${b.balanceUsd})` : ""}${topup}`,
    page,
  };
}

const pageOf = (v) => (typeof v === "string" && v.length <= 300 && /^https?:\/\/[^\s"<>]+$/.test(v) ? v : null);
/** What to do about a call the credits key could not pay for (the error's
 *  `credits` is true), or null for any other refusal. */
function creditsNextStep(err) {
  if (err?.credits !== true || err.status !== 402) return null;
  const b = err.body && typeof err.body === "object" ? err.body : {};
  if (WALLET_ONLY_REASONS.includes(err.reason)) return "This tool takes a wallet payment, not a credits key. Use another tool, or tell the user.";
  const page = pageOf(b.balancePage) ?? pageOf(err.balancePage);
  const at = page ? ` at ${page}` : "";
  if (err.reason === "unknown" || err.reason === "malformed") return `The credits key is not recognized. Do not call it again with this key: tell the user to copy the whole key again${page ? `, or to sign in${at} for a new one` : ""}.`;
  if (err.reason === "disabled" || err.reason === "frozen") return `The credits key cannot pay right now. Do not call it again until the user has checked it${at}.`;
  if (["daily_cap", "over_call_limit", "over_daily_limit"].includes(err.reason)) return `A limit set on the credits balance refused this call. Do not call it again until the user changes the limit${at}, or a daily limit resets.`;
  if (err.reason === "insufficient" || b.balanceUsd === 0) {
    return b.topup === null ? "The credits balance is too low for this call and new credits are not on sale here. Use a tool that runs free, or tell the user."
      : `The credits balance is too low for this call. Do not call it again until it is topped up: tell the user to add credits${at}.`;
  }
  return `The credits key could not pay for this call. Read the message; tell the user to check the key and its balance${at}.`;
}

/** A failed tool call as a plain object a model can read as the tool's
 *  result: `{ ok: false, error: { code, message, status, reason, retry,
 *  retryAfterSeconds, slug, paid, nextStep } }`. `nextStep` says in a
 *  sentence what to do. Fields the error does not carry are left out. */
export function toolErrorResult(e, { slug } = {}) {
  const err = agent402ErrorOf(e, { slug: slug ?? null });
  const code = typeof err?.code === "string" ? err.code : "CALL_FAILED";
  const error = { code, message: String(err?.message ?? err).slice(0, 2000) };
  for (const k of ["status", "reason", "retry", "retryAfterSeconds", "paid", "heldUsd", "repeatUntil", "limit", "jobUrl"]) if (err?.[k] != null) error[k] = err[k];
  const named = err?.slug ?? slug;
  if (named != null) error.slug = named;
  if (err?.needs) error.needs = err.needs;
  error.nextStep = creditsNextStep(err) || findNextStep(err, code) || NEXT_STEP[code === LEGACY_WALLET_REQUIRED ? PAYMENT_SETUP_REQUIRED : code] || "The call failed. Read the message before calling again.";
  return { ok: false, error };
}
