// Type declarations for agent402-client. The runtime is index.js (plain ES
// modules, zero dependencies); these declarations describe its public API.

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** An EIP-712 signer (a viem account works). */
export interface TypedDataSigner {
  address: string;
  /** Called with { domain: { name, version, chainId, verifyingContract }, types, primaryType, message }.
   *  The argument is left open so a viem account, whose own type is stricter, is assignable. */
  signTypedData(args: any): Promise<string> | string;
}

export interface GatewayOptions {
  /** Signer holding a USDC deposit in Circle Gateway. */
  signer: TypedDataSigner;
  /** Chain names or CAIP-2 ids whose batched accepts it may sign (default: any pinned EVM chain). */
  networks?: string[];
  /** Added or replacement GatewayWallet contracts, keyed "eip155:<chainId>". */
  verifyingContracts?: Record<string, string>;
}

export interface OutputValidator {
  /** Stable semantic id; namespaces the cache entry. */
  id: string;
  /** Return false or throw to reject delivery. */
  validate(body: unknown): unknown | Promise<unknown>;
  /** Per-validator bound in ms (default 5000). */
  timeoutMs?: number;
}

/** A job document polled from a slow route's job link. */
export interface JobProgress {
  status?: string;
  state?: string;
  stage?: string;
  progress?: number;
  etaSeconds?: number;
  [key: string]: unknown;
}

export interface Agent402Options {
  /** The service address. Left out: AGENT402_URL, else https://agent402.tools. */
  baseUrl?: string;
  /** An x402- or MPP-wrapped fetch that pays wallet-only tools. Under a spending cap (a $5 per-call cap by default) a paid call is never handed to it: pass `x402Client` and/or `mppClient`, or turn the caps off. */
  fetch?: FetchLike;
  /** Cache results in memory (default true). */
  cache?: boolean;
  /** Plain fetch (default: global fetch through distrustFetch). */
  fetchImpl?: FetchLike;
  /** A calling package's own product token ("name/version"). */
  userAgent?: string;
  /** The signer of the EVM wallet this client pays from (a viem account: address and signMessage). Its address is sent as X-Agent402-Wallet on paid calls, with a fresh X-Agent402-Wallet-Proof signed for that host and route, so a seller can quote a returning wallet its price on that call. A Gateway signer that can sign a message is used when omitted. */
  walletSigner?: { address: string; signMessage(args: { message: string }): Promise<string> };
  /** The network the wallet pays on (a chain name such as "celo", or a CAIP-2 id), sent as X-Agent402-Network on paid calls so the 402 leads with that network's accepts. Defaults to the first network withNetworkPreference set on x402Client. */
  network?: string | null;
  /** Refuse a TLS chain through a distrusted intermediate CA (default true). */
  tlsDistrust?: boolean;
  /** Resend the SDK's own request once on a connection reset, and with x402Client a paid request with the payment already signed (default true). */
  retryResets?: boolean;
  /** Per-call ceiling in USD (default 5; 0, "off" or null turns it off; a malformed value keeps the default and warns). Left out: AGENT402_MAX_PER_CALL or AGENT402_MAX_PER_CALL_USD, the lower of the two. */
  maxPerCallUsd?: number | string | null;
  /** Opt-in rolling-24h ceiling in USD (no cap unless set; null is none). Left out: AGENT402_MAX_USD_PER_DAY or AGENT402_DAILY_LIMIT_USD, the lower of the two. */
  dailyLimitUsd?: number | null;
  /** Opt-in rolling-24h ceiling per seller host in USD (no cap unless set). */
  maxPerHostUsd?: number | null;
  /** Opt-in ceiling on everything this client pays, for as long as it lives (one client per job is a budget per job). */
  maxTotalUsd?: number | null;
  /** The @x402/core x402Client: under a cap this client pays x402 offers itself with it, over its own fetch, and the caps are enforced on the amount it signs. */
  x402Client?: unknown;
  /** An mppx client (Mppx.create from mppx/client) or any signer with createCredential(response): under a cap this client pays MPP charges itself with it, and the challenge it hands the signer is checked against every cap first (a push-mode signer is never called over a cap). */
  mppClient?: { createCredential(response: Response): Promise<string> | string };
  /** Accepted for compatibility and not read: under a cap a paid call needs x402Client and/or mppClient. */
  payNetworks?: string[];
  /** A prepaid credits key (a402_...), read with or without quotes, spaces or a leading "Bearer" around it; any other malformed value throws a TypeError here. Left out, AGENT402_CREDITS_KEY is read unless `fetch`, `x402Client`, `mppClient` or `gateway` is passed, or `baseUrl` is another host than the default that AGENT402_URL does not name (a warning says so). null or "" is no key. */
  creditsKey?: string | null;
  /** Pay the Circle Gateway batched accept where a 402 offers one. */
  gateway?: GatewayOptions | null;
  /** Ceiling on a response body, enforced before parsing (default 96 MB; null disables). */
  maxResponseBytes?: number | null;
  outputValidator?: OutputValidator | null;
  /** Run slow routes as jobs: "auto" (default), true or false. */
  respondAsync?: "auto" | boolean;
  /** Overall wait for a job (default 15 minutes). */
  asyncTimeoutMs?: number;
  onProgress?: ((doc: JobProgress) => void) | null;
  /** How long each request may take (default 120000 ms); null waits as long as the connection stays open. */
  timeoutMs?: number | null;
}

export interface CallOptions {
  idempotencyKey?: string;
  cache?: boolean;
  maxResponseBytes?: number | null;
  outputValidator?: OutputValidator | null;
  respondAsync?: "auto" | boolean;
  asyncTimeoutMs?: number;
  onProgress?: ((doc: JobProgress) => void) | null;
  /** Allow this call to pay up to this many USD: replaces the per-call cap for the call. */
  maxUsd?: number;
  /** Replaces the client's per-request timeout for this call; null waits without one. */
  timeoutMs?: number | null;
}

export interface FindResult {
  slug: string;
  name?: string;
  /** What a paid call costs (for example "$0.001"). A tool with `free: true` is listed with this price and still runs free through call(). */
  price?: string;
  priceUsd?: number;
  /** True when call() runs this tool with no wallet and no charge, by solving a proof-of-work. False: it needs a wallet or a credits key. */
  free: boolean;
  /** How the free path runs: "proof-of-work", or null when there is none. */
  freeVia: "proof-of-work" | null;
  /** The server's own word for the same thing: true when a proof-of-work pays for the call. */
  computePayable?: boolean;
  required?: string[];
  description?: string;
  example?: unknown;
  inputSchema?: unknown;
  [key: string]: unknown;
}

export interface WorkflowMatch {
  slug: string;
  title?: string;
  tagline?: string;
  toolSlugs?: string[];
  score?: number;
  url?: string;
  promptName?: string;
  [key: string]: unknown;
}

export interface RouteAnswer {
  query: string;
  include: string;
  count: number;
  sellers: number;
  results: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface TopSellers {
  window: string;
  asOf: string;
  sort: string;
  include: string;
  totalSellers: number;
  results: Array<Record<string, unknown>>;
  warming?: true;
  source: string;
}

export interface SpendingSummary {
  dailyUsd: number;
  calls: number;
  byHost: Record<string, number>;
  heldUsd: number;
  heldCalls: number;
  heldByHost: Record<string, number>;
  /** Paid calls the built-in host served under its first-call allowance (not settled spend; the sent payment is held in `heldUsd` until its authorization expires). */
  freeCalls: number;
  limits: { maxPerCallUsd: number | null; dailyLimitUsd: number | null; maxPerHostUsd: number | null; maxTotalUsd: number | null };
}

/** What a client has paid since it was made. */
export interface RunSpend {
  totalUsd: number;
  /** Payments sent without a delivered answer; they count against maxTotalUsd until they can no longer settle. */
  heldUsd: number;
  /** What maxTotalUsd still allows; null with no cap. */
  remainingUsd: number | null;
  maxTotalUsd: number | null;
}

export interface CostEstimate {
  totalUsd: number;
  /** basis: "list" (catalog price), "quote" (this request's own 402) or "free" (proof-of-work). */
  calls: Array<{ slug: string; usd: number; basis: "list" | "quote" | "free" }>;
  /** False when the list costs more than maxTotalUsd has left. */
  withinTotal: boolean;
}

export interface PowChallenge {
  challenge: string;
  difficulty: number;
  token: string;
  [key: string]: unknown;
}

export class Agent402 {
  constructor(opts?: Agent402Options);
  readonly baseUrl: string;
  readonly userAgent: string;
  readonly walletAddress: string | null;
  readonly timeoutMs: number | null;
  find(task: string, opts?: { k?: number }): Promise<FindResult[]>;
  route(task: string, opts?: { k?: number; include?: "all" | "external" | "local"; network?: string }): Promise<RouteAnswer>;
  findWorkflows(task: string, opts?: { k?: number }): Promise<WorkflowMatch[]>;
  getWorkflowPrompt(slug: string, args?: Record<string, unknown>): Promise<{ messages: Array<{ role: string; content: unknown }>; [key: string]: unknown }>;
  topSellers(opts?: { limit?: number; sort?: "usd" | "calls"; include?: "external" | "all" }): Promise<TopSellers>;
  /** Call a tool. A JSON answer resolves to the parsed JSON; an answer that
   *  is not JSON (an image, audio, a zip, a CSV) resolves to a BinaryAnswer:
   *  `await a.call<BinaryAnswer>("qr", { text })`. */
  call<T = any>(slug: string, params?: Record<string, unknown>, opts?: CallOptions): Promise<T>;
  collectJob<T = any>(jobUrl: string, opts?: { timeoutMs?: number; onProgress?: (doc: JobProgress) => void; maxResponseBytes?: number | null }): Promise<T>;
  guardX402Client<C>(client: C): C;
  /** call(), with the running total beside the answer. */
  callWithSpend<T = any>(slug: string, params?: Record<string, unknown>, opts?: CallOptions): Promise<{ result: T; spend: RunSpend }>;
  /** call(), with the signed receipt and settlement of the delivered answer beside it. */
  callWithReceipt<T = any>(slug: string, params?: Record<string, unknown>, opts?: CallOptions): Promise<CallWithReceipt<T>>;
  /** Price a list of calls without paying for any. */
  estimate(calls: Array<{ slug: string; params?: Record<string, unknown> }>): Promise<CostEstimate>;
  /** Whether this client's credits key works and what is left on it. Free. */
  balance(): Promise<CreditsBalance>;
  runSpend(): RunSpend;
  spendingSummary(): SpendingSummary;
  clearCache(): void;
  static solvePow(pow: PowChallenge): string;
  static solvePowAsync(pow: PowChallenge): Promise<string>;
  static registerBuilderCode(walletAddress: string, opts?: { fetchImpl?: FetchLike }): Promise<{ builderCode: string; walletAddress: string }>;
}
export default Agent402;

/** What a credits key can do right now. */
export interface CreditsBalance {
  /** True for a key that pays for calls. */
  valid: boolean;
  /** Why it does not, or null. */
  reason: "not-set" | "malformed" | "unknown" | "disabled" | "refunded" | null;
  /** What is left in USD; null when the service gave no balance. */
  balanceUsd: number | null;
  /** The same in one sentence. */
  message: string;
  /** Where a person sees the balance and adds to it. */
  balancePage: string;
  /** The service's own answer (GET /api/credits/balance), or null. */
  details: Record<string, unknown> | null;
}
/** Whether a credits key works and what is left on it: `creditsKey`, else
 *  AGENT402_CREDITS_KEY. Free: nothing is paid. A host that does not answer
 *  throws NetworkError. */
export function creditsBalance(opts?: { creditsKey?: string | null; baseUrl?: string; fetchImpl?: FetchLike; userAgent?: string; timeoutMs?: number }): Promise<CreditsBalance>;
type ReadSetting = (name: string) => string | null | undefined;
/** The environment names each setting is read under. The address is read from the first of its names that is set. */
export const SETTING_NAMES: Readonly<{ url: readonly string[]; creditsKey: readonly string[]; maxPerCall: readonly string[]; dailyLimit: readonly string[] }>;
/** A pasted credits key without the quotes, spaces or leading "Bearer" around it. */
export function creditsKeyText<T>(value: T): T;
/** The option, else the setting it is read from (`read` replaces the process environment). */
export function creditsKeySetting(option?: string | null, opts?: { wallet?: boolean; baseUrl?: string | null; read?: ReadSetting; warn?: (message: string) => void }): string | null;
/** Whether a key from the environment may be used at `baseUrl`, an address passed in code: only at the hosted service or an address the environment names. */
export function envKeyGoesTo(baseUrl?: string | null, opts?: { read?: ReadSetting }): boolean;
export function baseUrlSetting(option?: string | null, opts?: { fallback?: string; read?: ReadSetting; warn?: (message: string) => void }): string;
export function maxPerCallSetting(option?: number | string | null, opts?: { read?: ReadSetting; warn?: (message: string) => void }): number | string | null | undefined;
export function dailyLimitSetting(option?: number | string | null, opts?: { read?: ReadSetting; warn?: (message: string) => void }): number | string | null;

/** An answer whose body is not JSON, as call() returns it. */
export class BinaryAnswer {
  constructor(init?: { contentType?: string; bytes?: Uint8Array; headers?: Headers | Record<string, string> });
  /** Always true: `if (out.binary)` tells it from a parsed JSON answer. */
  readonly binary: true;
  /** The content type without parameters, lower-cased (for example "image/png"). */
  readonly contentType: string;
  /** The body, byte for byte. */
  readonly bytes: Buffer;
  /** bytes.length. */
  readonly size: number;
  /** The answer's headers, names lower-cased. */
  readonly headers: Record<string, string>;
  /** The body decoded as UTF-8, for a textual type (text/*, XML, NDJSON, YAML). */
  readonly text?: string;
  /** The bytes as base64. */
  toBase64(): string;
  /** What JSON.stringify writes: { contentType, encoding: "base64", data, size }, or { contentType, text } for a textual type. */
  toJSON(): { contentType: string; encoding: "base64"; data: string; size: number } | { contentType: string; text: string };
}
/** True for a content type that names a body other than JSON (no content type reads false). */
export function isNonJsonContentType(contentType: string | null | undefined): boolean;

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
/** Every `code` an error of this SDK carries. */
export type Agent402ErrorCode = Agent402Error["code"];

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
  /** false when the server's error answer says this call was not charged (nothing is held for it); true when it says it was. */
  charged?: boolean;
}
/**
 * Every error this SDK throws, as a union discriminated by `code`:
 *
 *     try { await a.call(slug, input); }
 *     catch (e) {
 *       if (!(e instanceof Agent402Error)) throw e;   // a wrong argument (TypeError)
 *       switch (e.code) {
 *         case "INSUFFICIENT_FUNDS": e.needs; break;  // narrowed to InsufficientFundsError
 *         case "BAD_INPUT": e.body; break;
 *       }
 *     }
 *
 * `instanceof Agent402Error` narrows to this union, and `switch (e.code)`
 * narrows to one class. The value `Agent402Error` is the base class of all
 * of them (it can be extended and constructed).
 */
export type Agent402Error =
  | WalletRequiredError | SpendingLimitError | PaymentRedirectError | ResponseTooLargeError
  | OutputValidationError | GatewayPendingError | RequestTimeoutError | AsyncJobPendingError
  | InsufficientFundsError | PaymentRefusedError | BadInputError | UnknownToolError
  | RateLimitedError | ServerError | RequestFailedError | NetworkError | CallFailedError;
export const Agent402Error: {
  new (message?: string, options?: { cause?: unknown }): Agent402ErrorBase;
  readonly prototype: Agent402Error;
};
/** A paid tool was called with no way to pay (no `creditsKey`, no wallet), or
 *  a tool credits cannot pay for was called with a credits key alone. Nothing
 *  was signed or charged. */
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
  atSigning?: boolean;
  paid?: false | "unknown";
  /** Set when a cap is on and the 402 needs a signer this client was not given: x402Client for an x402 offer, mppClient for an MPP one, either for both. Refused unpaid. */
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
/** The server answered with an error status. The classes below share these fields. */
declare class ServerAnswerError extends Agent402ErrorBase {
  constructor(message: string, fields?: RequestFailureFields);
  /** The HTTP status of the answer (null only on a BadInputError made before a payment was signed). */
  status: number | null;
  slug: string | null;
  paid: boolean | "unknown";
  /** The server's retry word (such as "fund-wallet" or "same-payment"), else null. */
  retry: string | null;
  /** How long the server asked the caller to wait (its Retry-After), else null. */
  retryAfterSeconds: number | null;
  /** On a discovery read (find, route, the catalog): the path that failed and how many times it was tried. */
  surface?: string;
  attempts?: number;
  /** true when the server says the payment was taken before the call ran and the
   *  run failed (see ChargedCallFailure); false when it says nothing was charged. */
  charged?: boolean;
  refundOwed?: boolean;
  resent?: boolean;
  transaction?: string;
  refundStatusUrl?: string;
}
/** A payment was refused because the paying wallet (or its Circle Gateway
 *  deposit) holds too little, or has no account for the asset: HTTP 402 with
 *  reason "insufficient-funds" or "no-token-account". Nothing was paid on the
 *  built-in host (`paid: false`, nothing held against the caps). */
export class InsufficientFundsError extends ServerAnswerError {
  code: "INSUFFICIENT_FUNDS";
  status: 402;
  reason: "insufficient-funds" | "no-token-account" | (string & {}) | null;
  /** The server's statement of what the call asked for: network, asset, base-unit amount, dollars. */
  needs: { network?: string; asset?: string; amount?: string; usd?: number; [key: string]: unknown } | null;
}
/** Any other HTTP 402 answered to a request that could pay. */
export class PaymentRefusedError extends ServerAnswerError {
  code: "PAYMENT_REFUSED";
  status: 402;
  /** True when the refused payment was a prepaid credits key. */
  credits?: true;
  /** The page a credits key's balance and limits are read on. */
  balancePage?: string;
}
/** The input was refused: by the server (HTTP 400, 413, 414, 415 or 422), or
 *  here, before a payment was signed, when a field the route's 402 lists as
 *  required is missing (`status` null, `reason` "missing-input"). */
export class BadInputError extends ServerAnswerError {
  code: "BAD_INPUT";
  status: 400 | 413 | 414 | 415 | 422 | null;
  /** The required fields that were missing, when the check was made here. */
  missing?: string[];
}
/** HTTP 429. `retryAfterSeconds` says how long to wait. */
export class RateLimitedError extends ServerAnswerError {
  code: "RATE_LIMITED";
  status: 429;
}
/** HTTP 500 and above. */
export class ServerError extends ServerAnswerError {
  code: "SERVER_ERROR";
  status: number;
}
/** Any other error status (401, 403, 404, 409, 410 and so on). At runtime
 *  the five classes above extend this one. */
export class RequestFailedError extends ServerAnswerError {
  code: "REQUEST_FAILED";
  status: number;
}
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
/** Notes on a network failure the host it was sent to, which its message then names. Returns the error. */
export function noteHost<T>(e: T, url: unknown): T;
/** True for an error the runtime's fetch throws when no answer arrived. */
export function isNetworkFailure(e: unknown): boolean;
/** A failed tool call as a plain object to hand a model as the tool's result. */
export interface ToolErrorResult {
  ok: false;
  error: {
    code: Agent402ErrorCode | string;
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
/** The fields a call() error carries when the seller settled the payment
 *  before the call ran and the run failed: the amount counts as spent, the
 *  same payment was sent once more when this client could see it (`resent`),
 *  and the charge is owed back, refunded after review. Thrown as ServerError
 *  (or the class of its status). */
export interface ChargedCallFailure extends Error {
  status: number;
  slug: string;
  paid: true;
  charged: true;
  refundOwed: boolean;
  retry: "same-payment";
  resent: boolean;
  transaction?: string;
  refundStatusUrl?: string;
}
export class PaymentRedirectError extends Agent402ErrorBase {
  code: "PAYMENT_REDIRECT";
  slug: string;
  status: number | null;
  location: string | null;
  paid: false;
}
export class ResponseTooLargeError extends Agent402ErrorBase {
  code: "RESPONSE_TOO_LARGE";
  size: number;
  cap: number;
  slug?: string;
  paid: boolean;
  source?: string;
}
export class OutputValidationError extends Agent402ErrorBase {
  code: "OUTPUT_VALIDATION";
  slug?: string;
  contractId?: string;
  paid: boolean;
  cacheHit: boolean;
}
export class GatewayPendingError extends Agent402ErrorBase {
  code: "GATEWAY_PENDING";
  slug: string;
  /** The signed payment: resend it as PAYMENT-SIGNATURE, never a new signature. */
  paymentHeader: string;
  status: 402;
  paid: "unknown";
  retryAfterSeconds: number | null;
}
export class RequestTimeoutError extends Agent402ErrorBase {
  code: "REQUEST_TIMEOUT";
  timeoutMs: number;
  slug: string | null;
  paid: false | "unknown";
}
export class AsyncJobPendingError extends Agent402ErrorBase {
  code: "ASYNC_JOB_PENDING";
  jobUrl?: string;
  /** True when the job link itself is no longer there. */
  gone?: boolean;
  slug?: string;
  job: unknown;
  mayBeCharged: true;
}

/** The request header a paid call names its wallet in. */
export const WALLET_HINT_HEADER: "X-Agent402-Wallet";
/** The request header that proves the named wallet: `<unix seconds>.<signature>`. */
export const WALLET_PROOF_HEADER: "X-Agent402-Wallet-Proof";
/** The request header a paid call names its wallet's network in. */
export const NETWORK_HINT_HEADER: "X-Agent402-Network";
/** The hint value sent for a chain name or CAIP-2 id, or null when it is not one. */
export function networkHintValue(network: string): string | null;
/** The text a wallet signs (EIP-191) to prove it for one host and route at `time` (unix seconds). */
export function walletProofMessage(args: { host: string; route: string; wallet: string; time: string | number }): string;
export const DEFAULT_BASE_URL: string;
/** The per-call ceiling a client gets when maxPerCallUsd is not set (USD). */
export const DEFAULT_MAX_PER_CALL_USD: number;
/** The per-call ceiling a maxPerCallUsd value gives: the default when unset or malformed (warns), null when 0, "off" or null. */
export function perCallCeilingOf(value: unknown, warn?: (message: string) => void): number | null;
export const DEFAULT_REQUEST_TIMEOUT_MS: number;
export const DEFAULT_HOST_BLIND_HOLD_MS: number;
export const HOLD_SLACK_MS: number;
export const GATEWAY_KIND_NAME: "GatewayWalletBatched";
export const GATEWAY_MAX_TIMEOUT_SECONDS: number;
export const GATEWAY_VERIFYING_CONTRACTS: Readonly<Record<string, string>>;
export const MAX_POW_DIFFICULTY: number;
export const MAX_POW_TRIES_FACTOR: number;
export const MAX_VALIDITY_SECONDS: number;
/** Tempo's dollar tokens, the currencies an MPP tempo challenge is priced in. */
export const TEMPO_DOLLAR_TOKENS: readonly string[];
/** The USD value of one MPP charge challenge ({ method, intent, request }), or null when it cannot be priced. */
export function mppChallengeUsd(challenge: { method?: string; intent?: string; request?: string }): number | null;
/** A credits key with surrounding whitespace trimmed; null for null, undefined or "". Any other
 *  malformed value throws a TypeError naming `name` (default "creditsKey"), never the value. */
export function normalizeCreditsKey(value: unknown, name?: string): string | null;
/** False when a catalog row (GET /api/pricing) is a tool a credits key cannot pay for. */
export function creditsPayFor(row: unknown): boolean;
/** The expected form of an EVM private key, as a key error words it. */
export const EVM_KEY_FORM: string;
/** An EVM private key read with or without its 0x prefix, surrounding whitespace or one pair of
 *  quotes, as "0x" + 64 hex characters; throws an error naming `name` (default "AGENT_KEY") and
 *  the expected form, never the value. An unset or empty value throws that `name` is not set. */
export function normalizeEvmKey(raw: unknown, name?: string): `0x${string}`;
/** The same reading as normalizeEvmKey, or null for a value that is not a key. */
export function evmKeyOrNull(raw: unknown): `0x${string}` | null;
export const NETWORK_CAIP2: Readonly<Record<string, string>>;
export const NETWORK_NAMES: Readonly<Record<string, string[]>>;
export const KNOWN_ASSETS: Readonly<Record<string, Array<{ asset: string; decimals: number; symbol: string; name?: string; version?: string }>>>;
export const DISTRUSTED_SPKI_SHA256: Readonly<Record<string, string>>;

/** One x402 payment requirement (an entry of a 402's accepts). */
export interface PaymentAccept {
  scheme?: string;
  network?: string;
  asset?: string;
  amount?: string;
  maxAmountRequired?: string;
  payTo?: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

export function solvePowAsync(pow: { challenge: string; difficulty: number }, opts?: { useWorker?: boolean }): Promise<number>;
export function knownAsset(network: string, asset: string): { asset: string; decimals: number; symbol: string } | null;
export function acceptUsd(accept: PaymentAccept, x402Version?: number): number | null;
export function networkIdsOf(pref: string): string[];
export function quoted402Usd(res: Response): Promise<number | null>;
export function signedValidUntilMs(paymentPayload: unknown, opts?: { maxSeconds?: number; nowMs?: number }): number | null;
export function gatewayAcceptOf(accepts: PaymentAccept[], networks?: string[] | null, verifyingContracts?: Record<string, string>): PaymentAccept | null;
export function signGatewayPayment(accept: PaymentAccept, opts: { signer: TypedDataSigner; resource?: Record<string, unknown>; now?: () => number; nonce?: string; verifyingContracts?: Record<string, string> }): Promise<{ payload: Record<string, unknown>; header: string }>;
/** Keep only the offers on these networks, in this order. With none left it throws before signing; the error lists at most 12 of the seller's networks, each one only when it is known or an EVM chain number; any other reads "an unrecognized network". */
export function withNetworkPreference<C>(client: C, networks: string[]): C;
/** Pay only these addresses. Any other quote throws before signing; the error lists at most 12 of the seller's addresses, and text that does not decode as an address reads "an unrecognized address". */
export function withPayeeAllowlist<C>(client: C, payees: string[]): C;
export function distrustFetch(baseFetch?: FetchLike, opts?: { extraSpki?: string[] }): FetchLike;
export function distrustDispatcher(opts?: { extraSpki?: string[] }): Promise<unknown>;
export function distrustCheckServerIdentity(extraSpki?: string[]): (host: string, cert: unknown) => Error | undefined;
export function resetRetryFetch(baseFetch?: FetchLike, opts?: { pauseMs?: number }): FetchLike;
export function isConnectionReset(err: unknown): boolean;

/** The record a signed Agent402-Receipt carries. */
export interface ReceiptRecord {
  v: 1; id: string; iss: string | null; iat: string; method: string; path: string; slug: string | null;
  requestSha256: string; responseSha256: string; priceUsd: string | null; rail: string;
  network: string | null; payer: string | null; settlement: string | null; replay: boolean;
  /** The token's address, only for a payment in a token whose units are not dollars. */
  asset?: string;
  /** The address the payment paid; absent on a rail that has none and on receipts signed before it was added. */
  payTo?: string;
}
export interface ReceiptKey { kid: string; kty: "OKP"; crv: "Ed25519"; alg: "EdDSA"; x: string; status?: string; validFrom: string | null; validUntil: string | null }
export const RECEIPT_HEADER: "Agent402-Receipt";
export const RECEIPT_KEYS_PATH: string;
export function receiptRequestDigest(method: string, pathWithQuery: string, body?: unknown): string;
/** Check an Agent402-Receipt against the published keys (fetched from baseUrl when `keys` is absent). */
/** What callWithReceipt resolves to. */
export interface CallWithReceipt<T = any> {
  result: T;
  /** The Agent402-Receipt header of the delivered answer (a compact JWS); null when the server signed none. */
  receipt: string | null;
  /** The decoded x402 settlement (PAYMENT-RESPONSE); null on another rail or an unpaid call. */
  paymentResponse: { success?: boolean; transaction?: string; network?: string; payer?: string; [k: string]: unknown } | null;
  /** The MPP Payment-Receipt header as sent; null on another rail. */
  paymentReceipt: string | null;
  /** What was sent, as the receipt's request digest reads it; null when the answer came from this client's cache. */
  request: { method: string; path: string; body?: unknown } | null;
  /** True when the answer came from this client's cache: no request was made, so there is no receipt. */
  cached: boolean;
  /** Check the receipt against the published keys, the bytes received and the request sent. `reason` is "no_receipt" without one; `serverSigns` then says whether the server signs receipts at all (null when that could not be read) and `detail` says it in a sentence. */
  verify(opts?: { keys?: ReceiptKey[]; baseUrl?: string; fetchImpl?: FetchLike }): Promise<{ valid: boolean; reason: string | null; kid?: string; record?: ReceiptRecord; serverSigns?: boolean | null; detail?: string }>;
}
export function verifyReceipt(receipt: string, opts?: { keys?: ReceiptKey[] | { keys: ReceiptKey[] }; baseUrl?: string; fetchImpl?: FetchLike; body?: string | Uint8Array; request?: { method: string; path: string; body?: unknown } }): Promise<{ valid: boolean; reason: string | null; kid?: string; record?: ReceiptRecord }>;
/** The record a signed offer carries: the 402's quote, one digest per accept. */
export interface OfferRecord { v: 1; id: string; iss: string | null; iat: number; exp: number; method: string; resource: string; accepts: string[]; /** Each accept's signed payment window in seconds, index-aligned with accepts (absent on older offers). */ maxTimeoutSeconds?: (number | null)[] }
/** Kept for code that imports it; a 402 carries its offer in the body (`signedOffer`). */
export const OFFER_HEADER: "Agent402-Offer";
export const OFFER_KEYS_PATH: string;
/** The digest an offer lists for one accept (scheme, network, asset, payTo, amount). */
export function offerAcceptDigest(accept: { scheme?: string; network?: string; asset?: string; payTo?: string; amount?: string; maxAmountRequired?: string }): string;
/** Check a signed offer (a 402 body's `signedOffer`) against the published offer keys (fetched from baseUrl when `keys` is absent), and, when given, the method, resource, the accept about to be paid and the decoded PAYMENT-REQUIRED. */
/** One inclusion proof of the receipt log: the `proof` of `POST /api/receipt-log/proof`. */
export interface ReceiptLogProof { v: 1; day: string; index: number; siblings: string[] }
/** Check a receipt and its place in the daily receipt log with no request to the server: the signature against `keys` you saved earlier (required; never fetched here), then the proof against the day's `root` you read from the chain or the repository entry. */
export function verifyReceiptInclusion(receipt: string, opts: { keys: ReceiptKey[] | { keys: ReceiptKey[] }; proof: ReceiptLogProof; root: string; body?: string | Uint8Array; request?: { method: string; path: string; body?: unknown } }): Promise<{ valid: boolean; reason: string | null; /** One sentence saying what the reason means; null when valid. */ detail: string | null; kid?: string; record?: ReceiptRecord; day?: string; root?: string }>;
export function verifyOffer(offer: string, opts?: { keys?: ReceiptKey[]; baseUrl?: string; fetchImpl?: FetchLike; method?: string; resource?: string; accept?: object; paymentRequired?: object; now?: number; clockSkewSeconds?: number }): Promise<{ valid: boolean; reason: string | null; kid?: string; record?: OfferRecord; checks?: Record<string, boolean> }>;
/** The tag of the server-sent comment line (`: agent402-receipt <receipt>`) that ends a settled streamed answer with its receipt. */
export const RECEIPT_SSE_COMMENT: "agent402-receipt";
/** Split a streamed answer into the bytes its receipt covers and the receipt (null when it ends with none). */
export function splitStreamedReceipt(streamed: string | Uint8Array): { body: Uint8Array; receipt: string | null };
/** Check the receipt line that ends a streamed answer against the bytes streamed before it (reason "no_stream_receipt" when it carries none). */
export function verifyStreamedReceipt(streamed: string | Uint8Array, opts?: { keys?: ReceiptKey[]; baseUrl?: string; fetchImpl?: FetchLike; request?: { method: string; path: string; body?: unknown } }): Promise<{ valid: boolean; reason: string | null; kid?: string; record?: ReceiptRecord }>;
/** The default ceiling on a response body, in bytes (96 MB). */
export declare const DEFAULT_MAX_RESPONSE_BYTES: number;
/** A find() row with `free` and `freeVia` added from its `computePayable`. */
export function withFreeField<T>(row: T): T;
