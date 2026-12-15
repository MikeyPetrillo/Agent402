// Type declarations for agent402-client. The runtime is index.js (plain ES
// modules, zero dependencies); these declarations describe its public API.

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** An EIP-712 signer (a viem account works). */
export interface TypedDataSigner {
  address: string;
  signTypedData(args: {
    domain: { name: string; version: string; chainId: number; verifyingContract: string };
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<string> | string;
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
  /** Default https://agent402.tools */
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
  /** Per-call ceiling in USD (default 5; 0, "off" or null turns it off; a malformed value keeps the default and warns). */
  maxPerCallUsd?: number | string | null;
  /** Opt-in rolling-24h ceiling in USD (no cap unless set). */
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
  /** A prepaid credits key (a402_...). */
  creditsKey?: string;
  /** Pay the Circle Gateway batched accept where a 402 offers one. */
  gateway?: GatewayOptions | null;
  /** Ceiling on a response body, enforced before parsing (default 128 MB; null disables). */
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
  price?: string;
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
  /** Price a list of calls without paying for any. */
  estimate(calls: Array<{ slug: string; params?: Record<string, unknown> }>): Promise<CostEstimate>;
  runSpend(): RunSpend;
  spendingSummary(): SpendingSummary;
  clearCache(): void;
  static solvePow(pow: PowChallenge): string;
  static solvePowAsync(pow: PowChallenge): Promise<string>;
  static registerBuilderCode(walletAddress: string, opts?: { fetchImpl?: FetchLike }): Promise<{ builderCode: string; walletAddress: string }>;
}
export default Agent402;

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

/** The `code` of each named error, by class name. */
export const ERROR_CODES: Readonly<{
  WalletRequiredError: "WALLET_REQUIRED";
  SpendingLimitError: "SPENDING_LIMIT";
  PaymentRedirectError: "PAYMENT_REDIRECT";
  ResponseTooLargeError: "RESPONSE_TOO_LARGE";
  OutputValidationError: "OUTPUT_VALIDATION";
  GatewayPendingError: "GATEWAY_PENDING";
  RequestTimeoutError: "REQUEST_TIMEOUT";
  AsyncJobPendingError: "ASYNC_JOB_PENDING";
}>;
/** The base class of every error this SDK throws by name: catch the family
 *  with `instanceof Agent402Error` and branch on `code`. An error passed
 *  through from a server answer (a plain Error with `status`) is not one. */
export class Agent402Error extends Error {
  constructor(message?: string, options?: { cause?: unknown });
  code?: string;
}
/** A wallet-only tool was called with no way to pay (no `fetch` that pays
 *  over x402 or MPP, no `creditsKey`). Nothing was signed or charged. */
export class WalletRequiredError extends Agent402Error {
  name: "WalletRequiredError";
  code: "WALLET_REQUIRED";
  slug: string;
  status: 402;
  paid: false;
}
export class SpendingLimitError extends Agent402Error {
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
  reason?: "x402-client-required" | "mpp-client-required" | "payment-client-required";
  [key: string]: unknown;
}
/** The fields a call() error carries when the seller settled the payment
 *  before the call ran and the run failed: the amount counts as spent, the
 *  same payment was sent once more when this client could see it (`resent`),
 *  and the charge is owed back, refunded after review. */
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
export class PaymentRedirectError extends Agent402Error {
  code: "PAYMENT_REDIRECT";
  slug: string;
  status: number | null;
  location: string | null;
  paid: false;
}
export class ResponseTooLargeError extends Agent402Error {
  code: "RESPONSE_TOO_LARGE";
  size: number;
  cap: number;
  slug?: string;
  paid: boolean;
  source?: string;
}
export class OutputValidationError extends Agent402Error {
  code: "OUTPUT_VALIDATION";
  slug?: string;
  contractId?: string;
  paid: boolean;
  cacheHit: boolean;
}
export class GatewayPendingError extends Agent402Error {
  code: "GATEWAY_PENDING";
  slug: string;
  /** The signed payment: resend it as PAYMENT-SIGNATURE, never a new signature. */
  paymentHeader: string;
  status: 402;
  paid: "unknown";
  retryAfterSeconds: number | null;
}
export class RequestTimeoutError extends Agent402Error {
  code: "REQUEST_TIMEOUT";
  timeoutMs: number;
  slug: string | null;
  paid: false | "unknown";
}
export class AsyncJobPendingError extends Agent402Error {
  code: "ASYNC_JOB_PENDING";
  jobUrl?: string;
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
/** The expected form of an EVM private key, as a key error words it. */
export const EVM_KEY_FORM: string;
/** An EVM private key read with or without its 0x prefix, surrounding whitespace or one pair of
 *  quotes, as "0x" + 64 hex characters; throws an error naming `name` (default "AGENT_KEY") and
 *  the expected form, never the value. */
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
export function withNetworkPreference<C>(client: C, networks: string[]): C;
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
export function verifyReceipt(receipt: string, opts?: { keys?: ReceiptKey[]; baseUrl?: string; fetchImpl?: FetchLike; body?: string | Uint8Array; request?: { method: string; path: string; body?: unknown } }): Promise<{ valid: boolean; reason: string | null; kid?: string; record?: ReceiptRecord }>;
/** The record a signed offer carries: the 402's quote, one digest per accept. */
export interface OfferRecord { v: 1; id: string; iss: string | null; iat: number; exp: number; method: string; resource: string; accepts: string[]; /** Each accept's signed payment window in seconds, index-aligned with accepts (absent on older offers). */ maxTimeoutSeconds?: (number | null)[] }
/** Kept for code that imports it; a 402 carries its offer in the body (`signedOffer`). */
export const OFFER_HEADER: "Agent402-Offer";
export const OFFER_KEYS_PATH: string;
/** The digest an offer lists for one accept (scheme, network, asset, payTo, amount). */
export function offerAcceptDigest(accept: { scheme?: string; network?: string; asset?: string; payTo?: string; amount?: string; maxAmountRequired?: string }): string;
/** Check a signed offer (a 402 body's `signedOffer`) against the published offer keys (fetched from baseUrl when `keys` is absent), and, when given, the method, resource, the accept about to be paid and the decoded PAYMENT-REQUIRED. */
export function verifyOffer(offer: string, opts?: { keys?: ReceiptKey[]; baseUrl?: string; fetchImpl?: FetchLike; method?: string; resource?: string; accept?: object; paymentRequired?: object; now?: number; clockSkewSeconds?: number }): Promise<{ valid: boolean; reason: string | null; kid?: string; record?: OfferRecord; checks?: Record<string, boolean> }>;
/** The tag of the server-sent comment line (`: agent402-receipt <receipt>`) that ends a settled streamed answer with its receipt. */
export const RECEIPT_SSE_COMMENT: "agent402-receipt";
/** Split a streamed answer into the bytes its receipt covers and the receipt (null when it ends with none). */
export function splitStreamedReceipt(streamed: string | Uint8Array): { body: Uint8Array; receipt: string | null };
/** Check the receipt line that ends a streamed answer against the bytes streamed before it (reason "no_stream_receipt" when it carries none). */
export function verifyStreamedReceipt(streamed: string | Uint8Array, opts?: { keys?: ReceiptKey[]; baseUrl?: string; fetchImpl?: FetchLike; request?: { method: string; path: string; body?: unknown } }): Promise<{ valid: boolean; reason: string | null; kid?: string; record?: ReceiptRecord }>;
/** The default ceiling on a response body, in bytes (128 MB). */
export declare const DEFAULT_MAX_RESPONSE_BYTES: number;
