// The base class and codes of every error this SDK throws by name.
//
// A caller catches the family with `e instanceof Agent402Error` and branches
// on `e.code`, a stable string, without reading the message. Each named error
// keeps its own class, name and fields; an error the SDK passes through from
// a server answer or the runtime (a plain Error with `status`) is not one of
// these.

/** The `code` of each named error, by class name. */
export const ERROR_CODES = Object.freeze({
  WalletRequiredError: "WALLET_REQUIRED",
  SpendingLimitError: "SPENDING_LIMIT",
  PaymentRedirectError: "PAYMENT_REDIRECT",
  ResponseTooLargeError: "RESPONSE_TOO_LARGE",
  OutputValidationError: "OUTPUT_VALIDATION",
  GatewayPendingError: "GATEWAY_PENDING",
  RequestTimeoutError: "REQUEST_TIMEOUT",
  AsyncJobPendingError: "ASYNC_JOB_PENDING",
});

export class Agent402Error extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "Agent402Error";
  }
}
