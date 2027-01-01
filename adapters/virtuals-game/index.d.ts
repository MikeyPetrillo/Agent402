// Type declarations for agent402-worker-functions. The runtime is index.js
// (plain ES modules on agent402-client); these declarations describe its
// public API. The GAME SDK and the payment peers are typed loosely, so the
// declarations import nothing from those peers.

import type { Agent402, FetchLike } from "agent402-client";

export interface Agent402FunctionOptions {
  /** Default "https://agent402.tools". */
  baseUrl?: string;
  /** Fetch used for free discovery and as the base of the paying fetch (default: the global fetch). */
  fetchImpl?: FetchLike;
  /** A fetch that pays over x402 (wrapped by @x402/fetch). Pass x402Client with it. */
  payFetch?: FetchLike;
  /** The x402 client behind payFetch, so the ceilings hold on the payment that is signed. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  x402Client?: any;
  /** An mppx client (Mppx.create from mppx/client) or any signer with createCredential(response): MPP charges are paid with it while a ceiling is set; with every ceiling off and a wallet set, calls are paid through the x402 wallet alone. */
  mppClient?: { createCredential(response: Response): Promise<string> | string } | null;
  /** A hex EVM spending key; the paying fetch is built from it (needs @x402/fetch, @x402/evm, viem). */
  walletKey?: string | null;
  /** A prepaid credits key (a402_...); takes the place of walletKey when both are set. Unset, AGENT402_CREDITS_KEY is read when no wallet option (`walletKey`, `payFetch`, `x402Client`, `mppClient`) is passed; null reads neither. Whitespace is trimmed; any other malformed value throws a TypeError. */
  creditsKey?: string | null;
  /** Ceiling on one paid call in USD (default 5); 0 or "off" turns it off; a value that does not parse keeps the default. */
  maxPerCallUsd?: number | string | null;
  /** Ceiling on rolling 24-hour paid spend in USD (opt-in). */
  dailyLimitUsd?: number | null; // left out: AGENT402_MAX_USD_PER_DAY
  /** Ceiling on rolling 24-hour paid spend to one seller host in USD (opt-in). */
  maxPerHostUsd?: number | null;
  /** Catalog tools to expose as their own functions (default FLAGSHIP_SLUGS; [] for none). */
  slugs?: readonly string[] | null;
  /** The GAME SDK module (imported from the host when omitted). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  game?: any;
}

export interface Agent402WorkerOptions extends Agent402FunctionOptions {
  id?: string;
  name?: string;
  description?: string;
}

export interface GameFunctionArgSpec {
  name: string;
  description: string;
  type?: string;
  optional?: boolean;
}

/** One function as a plain object; executable never throws. */
export interface Agent402FunctionSpec {
  name: string;
  description: string;
  args: GameFunctionArgSpec[];
  executable(args: Record<string, unknown>, logger?: (msg: string) => void): Promise<{ status: "done" | "failed"; feedback: string }>;
}

export const FLAGSHIP_SLUGS: readonly string[];
export const DEFAULT_MAX_PER_CALL_USD: number;
export const MAX_ROWS: number;
/** The ceiling agent402-client gets for a setting: the default when unset, null for 0 or "off". */
export function resolveMaxPerCallUsd(v: unknown, warn?: (message: string) => void): number | null;
/** A GAME argument read into the type its schema property names; throws on a value that does not read. */
export function coerceArg(value: unknown, prop?: { type?: string | string[] }): unknown;
/** The functions as plain objects, with the client they share. */
export function agent402FunctionSpecs(opts?: Agent402FunctionOptions): Promise<{ specs: Agent402FunctionSpec[]; client: Agent402; slugs: string[]; skipped: string[] }>;
/** The functions as GameFunction instances (needs @virtuals-protocol/game). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function agent402Functions(opts?: Agent402FunctionOptions): Promise<{ functions: any[]; client: Agent402; slugs: string[]; skipped: string[] }>;
/** A GameWorker holding every function (needs @virtuals-protocol/game). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function agent402Worker(opts?: Agent402WorkerOptions): Promise<any>;
export default agent402Worker;
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";
export type { Agent402ErrorCode, CreditsBalance, ToolErrorResult } from "agent402-client";
