// Type declarations for errors.js, the error family of the Agent402 buyer
// packages (the file agent402-client ships). Identical in every adapter that
// carries its own copy of errors.js.

/** The `code` of a paid call made with no way to pay set up. */
export const PAYMENT_SETUP_REQUIRED: "PAYMENT_SETUP_REQUIRED";
/** The older name of the same constant: it equals PAYMENT_SETUP_REQUIRED. */
export const WALLET_REQUIRED: "PAYMENT_SETUP_REQUIRED";

/** The `code` of each named error, by class name. */
export const ERROR_CODES: Readonly<{
  WalletRequiredError: "PAYMENT_SETUP_REQUIRED";
  SpendingLimitError: "SPENDING_LIMIT";
  PaymentRedirectError: "PAYMENT_REDIRECT";
  ResponseTooLargeError: "RESPONSE_TOO_LARGE";
  OutputValidationError: "OUTPUT_VALIDATION";
  GatewayPendingError: "GATEWAY_PENDING";
  RequestTimeoutError: "REQUEST_TIMEOUT";
  AsyncJobPendingError: "ASYNC_JOB_PENDING";
  InsufficientFundsError: "INSUFFICIENT_FUNDS";
  PaymentRefusedError: "PAYMENT_REFUSED";
  BadInputError: "BAD_INPUT";
  UnknownToolError: "UNKNOWN_TOOL";
  RateLimitedError: "RATE_LIMITED";
  ServerError: "SERVER_ERROR";
  RequestFailedError: "REQUEST_FAILED";
  NetworkError: "NETWORK_ERROR";
  CallFailedError: "CALL_FAILED";
}>;

// Only what is marked `export` below is exported.
export {};

/** What every error of the family carries. */
declare class Agent402ErrorBase extends Error {
  constructor(message?: string, options?: { cause?: unknown });
  /** A stable word for the kind of failure; branch on it, not on the message. */
  code: string;
  /** The HTTP status of the server's answer; null when no server answered. */
  status: number | null;
  /** The server's own reason word (such as "insufficient-funds"), else null. */
  reason: string | null;
  /** The server's parsed answer, else null. */
  body: unknown;
  /** The tool the call named, when the error belongs to one call. */
  slug?: string | null;
  /** false: nothing was paid. "unknown": a payment was sent and its outcome is not known. true: the server says it was charged. */
  paid?: boolean | "unknown";
  /** The amount held against the spending caps for a sent payment whose outcome is unknown. */
  heldUsd?: number;
  /** On a call whose payment may have been taken and whose answer did not arrive: until when (ISO time) the same call can be repeated for that answer. The message says what the repeat does. */
  repeatUntil?: string;
}
/** A paid tool was called with no way to pay, or a tool credits cannot pay for
 *  was called with a credits key alone. Nothing was signed or charged. */
export class WalletRequiredError extends Agent402ErrorBase {
  constructor(slug: string, message?: string, fields?: { body?: unknown });
  name: "WalletRequiredError";
  code: "PAYMENT_SETUP_REQUIRED";
  /** The code versions before this one used. */
  legacyCode: "WALLET_REQUIRED";
  slug: string;
  status: 402;
  paid: false;
}
/** `WalletRequiredError` under a name that says nothing of a wallet: the same class, so `instanceof` holds for both. `e.name` stays "WalletRequiredError". */
export const PaymentSetupRequiredError: typeof WalletRequiredError;
export type PaymentSetupRequiredError = WalletRequiredError;
/** A paid call would break a spending cap, or cannot be held to one. */
export class SpendingLimitError extends Agent402ErrorBase {
  constructor(message: string, details?: Record<string, unknown>);
  code: "SPENDING_LIMIT";
  /** Which cap refused: "maxPerCallUsd", "dailyLimitUsd", "maxPerHostUsd", "maxTotalUsd", "knownAsset" or "signing". */
  limit: string;
  slug?: string;
  priceUsd?: number | null;
  cap?: number;
  listPriceUsd?: number;
  spent?: number;
  heldUsd?: number;
  /** What the call had already signed when a later payment was refused. */
  signedUsd?: number;
  atSigning?: boolean;
  paid?: false | "unknown";
  /** Set when a cap is on and the 402 needs a signer that was not passed: x402Client for an x402 offer, mppClient for an MPP one, either for both. Refused unpaid. */
  reason: "x402-client-required" | "mpp-client-required" | "payment-client-required" | null;
  [key: string]: unknown;
}
/** No tool has this slug in the catalog that was read. Nothing was sent. */
export class UnknownToolError extends Agent402ErrorBase {
  constructor(slug: string, message?: string, options?: { findTool?: string });
  /** The search tool the model was given, when there is one: nextStep points to it. */
  findTool?: string;
  code: "UNKNOWN_TOOL";
  slug: string;
  status: 404;
  paid: false;
}
/** What an error made from a server's error answer carries. */
export interface RequestFailureFields {
  status?: number | null;
  slug?: string | null;
  body?: unknown;
  reason?: string | null;
  paid?: boolean | "unknown";
  retryAfterSeconds?: number | null;
  [key: string]: unknown;
}
/** The fields every error made from a server's error answer carries. */
export interface ServerAnswerFields {
  /** The server's retry word (such as "fund-wallet" or "same-payment"), else null. */
  retry: string | null;
  /** How long the server asked the caller to wait (its Retry-After), else null. */
  retryAfterSeconds: number | null;
  /** On a discovery read (find, route, the catalog): how many times it was tried. */
  attempts?: number;
}
/** A payment was refused because the paying wallet (or its Circle Gateway
 *  deposit) holds too little, or has no account for the asset: HTTP 402 with
 *  reason "insufficient-funds" or "no-token-account". */
export class InsufficientFundsError extends Agent402ErrorBase {
  constructor(message: string, fields?: RequestFailureFields);
  code: "INSUFFICIENT_FUNDS";
  status: 402;
  reason: "insufficient-funds" | "no-token-account" | (string & {}) | null;
  /** The server's statement of what the call asked for: network, asset, base-unit amount, dollars. */
  needs: { network?: string; asset?: string; amount?: string; usd?: number; [key: string]: unknown } | null;
}
export interface InsufficientFundsError extends ServerAnswerFields {}
/** Any other HTTP 402 answered to a request that could pay. */
export class PaymentRefusedError extends Agent402ErrorBase {
  constructor(message: string, fields?: RequestFailureFields);
  code: "PAYMENT_REFUSED";
  status: 402;
  /** True when the refused payment was a prepaid credits key. */
  credits?: true;
  /** The page a credits key's balance and limits are read on. */
  balancePage?: string;
}
export interface PaymentRefusedError extends ServerAnswerFields {}
/** The input was refused: by the server (HTTP 400, 413, 414, 415 or 422), or
 *  by agent402-client before a payment was signed, when a field the route's
 *  402 lists as required is missing (`status` null, `reason` "missing-input"). */
export class BadInputError extends Agent402ErrorBase {
  constructor(message: string, fields?: RequestFailureFields);
  code: "BAD_INPUT";
  status: 400 | 413 | 414 | 415 | 422 | null;
  /** The required fields that were missing, when the check was made before paying. */
  missing?: string[];
}
export interface BadInputError extends ServerAnswerFields {}
/** HTTP 429. `retryAfterSeconds` says how long to wait. */
export class RateLimitedError extends Agent402ErrorBase {
  constructor(message: string, fields?: RequestFailureFields);
  code: "RATE_LIMITED";
  status: 429;
}
export interface RateLimitedError extends ServerAnswerFields {}
/** HTTP 500 and above. */
export class ServerError extends Agent402ErrorBase {
  constructor(message: string, fields?: RequestFailureFields);
  status: number;
  code: "SERVER_ERROR";
}
export interface ServerError extends ServerAnswerFields {}
/** Any other error status (401, 403, 404, 409, 410 and so on). At runtime the
 *  five classes above extend this one. */
export class RequestFailedError extends Agent402ErrorBase {
  constructor(message: string, fields?: RequestFailureFields);
  status: number;
  code: "REQUEST_FAILED";
}
export interface RequestFailedError extends ServerAnswerFields {}
/** No server answer arrived. `cause` is the runtime's own error. */
export class NetworkError extends Agent402ErrorBase {
  constructor(message: string, fields?: { cause?: unknown; slug?: string | null; [key: string]: unknown });
  code: "NETWORK_ERROR";
  status: null;
}
/** A call failed in this process with an error that is none of the others (a
 *  signer that threw, a wrapper that refused a quote). `cause` is that error. */
export class CallFailedError extends Agent402ErrorBase {
  constructor(message: string, fields?: { cause?: unknown; slug?: string | null; [key: string]: unknown });
  code: "CALL_FAILED";
  /** The cause's own `code`, when it had one. */
  causeCode?: string;
}
/** A slow tool's paid run was still going when the wait ended (async-job.js).
 *  Make the same call again to collect it: the run is not paid for twice. */
export class AsyncJobPendingError extends Agent402ErrorBase {
  code: "ASYNC_JOB_PENDING";
  /** The free link that carries the answer once it is ready. */
  jobUrl?: string;
  /** True when that link is no longer there. */
  gone?: boolean;
  job: unknown;
  mayBeCharged: true;
}
/** An error of the family that has no class of its own in this file: a
 *  refused redirect ("PAYMENT_REDIRECT") or an answer over the size ceiling
 *  ("RESPONSE_TOO_LARGE"), and agent402-client's further named errors. */
export interface OtherAgent402Error extends Agent402ErrorBase {
  name: string;
  code: "PAYMENT_REDIRECT" | "RESPONSE_TOO_LARGE" | "OUTPUT_VALIDATION" | "GATEWAY_PENDING" | "REQUEST_TIMEOUT";
}
/**
 * Every error of the family, as a union discriminated by `code`:
 *
 *     try { await tool.execute(input); }
 *     catch (e) {
 *       if (!(e instanceof Agent402Error)) throw e;   // a wrong argument (TypeError)
 *       switch (e.code) {
 *         case "INSUFFICIENT_FUNDS": e.needs; break;  // narrowed to InsufficientFundsError
 *         case "BAD_INPUT": e.body; break;
 *       }
 *     }
 *
 * `instanceof Agent402Error` narrows to this union and `switch (e.code)` to
 * one member. The value `Agent402Error` is the base class of all of them.
 */
export type Agent402Error =
  | WalletRequiredError | SpendingLimitError | UnknownToolError
  | InsufficientFundsError | PaymentRefusedError | BadInputError
  | RateLimitedError | ServerError | RequestFailedError | NetworkError | CallFailedError
  | AsyncJobPendingError
  | OtherAgent402Error;
export const Agent402Error: {
  new (message?: string, options?: { cause?: unknown }): Agent402ErrorBase;
  readonly prototype: Agent402Error;
};
/** Every `code` an error of the family carries. */
export type Agent402ErrorCode = Agent402Error["code"];
/** The reasons a 402 gives for a wallet that cannot cover the price. */
export const FUNDING_REASONS: readonly ["insufficient-funds", "no-token-account"];
/** The class a server's error answer is thrown as, from its status and body. */
export function errorClassFor(status: number, body?: unknown, said?: string | null): typeof InsufficientFundsError | typeof PaymentRefusedError | typeof BadInputError | typeof RateLimitedError | typeof ServerError | typeof RequestFailedError;
/** The error for a server's error answer. */
export function errorOfAnswer(message: string, fields?: RequestFailureFields): InsufficientFundsError | PaymentRefusedError | BadInputError | RateLimitedError | ServerError | RequestFailedError;
/** Any thrown value as a member of the family; a wrong-argument TypeError or RangeError is returned as it is. */
export function agent402ErrorOf(e: unknown, opts?: { slug?: string | null; unpaid?: boolean }): Agent402Error | TypeError | RangeError;
/** True when a server's error body states that nothing was charged: `charged: false`, or, with no `charged` field, a plain unconditional sentence. */
export function saysNotCharged(body: unknown): boolean;
/** True for an error the runtime's fetch throws when no answer arrived. */
export function isNetworkFailure(e: unknown): boolean;
/** A failed tool call as a plain object to hand a model as the tool's result. */
export interface ToolErrorResult {
  ok: false;
  error: {
    code: string;
    message: string;
    /** One sentence saying what to do next. */
    nextStep: string;
    status?: number;
    reason?: string;
    retry?: string;
    retryAfterSeconds?: number;
    slug?: string;
    paid?: boolean | "unknown";
    heldUsd?: number;
    repeatUntil?: string;
    limit?: string;
    needs?: Record<string, unknown>;
    /** The link of a paid run still going (ASYNC_JOB_PENDING). */
    jobUrl?: string;
  };
}
export function toolErrorResult(e: unknown, opts?: { slug?: string }): ToolErrorResult;
