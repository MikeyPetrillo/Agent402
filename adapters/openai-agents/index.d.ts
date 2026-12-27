// Type declarations for agent402-runner-tools. The runtime is index.js (plain ES modules,
// no dependencies); these declarations describe its public API. The
// framework objects it returns are typed loosely, so the declarations import
// nothing from the framework (an optional peer).

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Agent402ToolOptions {
  /** The service address. Left out: AGENT402_URL, else "https://agent402.tools". */
  baseUrl?: string;
  /** An x402-wrapped fetch that pays paid tools from a wallet. */
  fetch?: FetchLike;
  /** Plain fetch for unpaid lookups (default: the global fetch). */
  fetchImpl?: FetchLike;
  /**
   * Ceiling on what one paid call signs, in USD (default 5; 0, "off" or null
   * turns it off). With `x402Client` (x402) and/or `mppClient` (MPP), the caps
   * hold to the amount signed, and every payment the call signs counts toward
   * it. A 402 with no signer for it is refused before any payment is sent (a
   * SpendingLimitError whose `reason` names what to pass); turn the caps off
   * to pay through `fetch` alone. Left out: AGENT402_MAX_PER_CALL or
   * AGENT402_MAX_PER_CALL_USD, the lower of the two.
   */
  maxPerCallUsd?: number | string | null;
  /** Opt-in rolling 24-hour total of what paid calls sign, in USD. Like `maxPerCallUsd`, it needs `x402Client` and/or `mppClient`. Left out: AGENT402_MAX_USD_PER_DAY or AGENT402_DAILY_LIMIT_USD, the lower of the two. */
  dailyLimitUsd?: number | string | null;
  /**
   * The @x402/core x402Client the payment fetch wraps (recommended). With a
   * cap set, the adapter reads each paid call's 402 itself, has this client
   * sign one payment inside the caps and sends the request with it through
   * `fetchImpl`. The payment `fetch` is never handed a capped call.
   */
  x402Client?: X402ClientLike;
  /**
   * An mppx client (Mppx.create from mppx/client) or any signer with
   * createCredential(response). With a cap set, the adapter prices the 402's
   * MPP charge and checks it against what the caps leave before handing the
   * signer that one challenge (a push-mode signer is never called over a
   * cap), then sends the request with the credential through `fetchImpl`.
   */
  mppClient?: { createCredential(response: Response): Promise<string> | string };
  /**
   * A prepaid credits key (`a402_...`) that pays most paid tools, those
   * on Agent402's own services, with no wallet. Unset, AGENT402_CREDITS_KEY is
   * read when no wallet option (`fetch`, `x402Client`, `mppClient`) is passed;
   * `null` reads neither. Quotes, spaces and a leading "Bearer" around it are
   * dropped; any other malformed value throws a TypeError. The spending caps apply to credits calls too.
   */
  creditsKey?: string | null;
  /** How long to wait for a slow tool's run, in ms (default 15 minutes). A run still going then throws AsyncJobPendingError; the same call made again collects it and pays nothing more. */
  asyncTimeoutMs?: number;
  /**
   * true: agent402_call resolves to a `ToolCallWithReceipt` (the answer beside
   * the signed receipt and settlement of the response that delivered it) in
   * place of the answer alone. Default false.
   */
  withReceipt?: boolean;
  /**
   * true: a tool call that fails resolves to a `ToolErrorResult`
   * (`{ ok: false, error: { code, message, nextStep, ... } }`) in place of
   * throwing, so the model reads what went wrong and what to do. A wrong
   * argument still throws. Default false: a failed call of your own (a spec's
   * `execute`) throws an Agent402Error. In a run, the tools from
   * agent402Tools() hand the model that error object either way.
   */
  returnErrors?: boolean;
}

/** What agent402_call resolves to with `withReceipt: true`. */
export interface ToolCallWithReceipt<T = unknown> {
  /** The tool's answer, as a plain call returns it. */
  result: T;
  /** The Agent402-Receipt header of the delivered answer (a compact JWS), or null when the server signed none. */
  receipt: string | null;
  /** The decoded x402 settlement (PAYMENT-RESPONSE), or null on another rail. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  paymentResponse: Record<string, any> | null;
  /** The MPP Payment-Receipt header, or null. */
  paymentReceipt: string | null;
  /** The request the receipt's digest covers: method, path with query, and the body sent. */
  request: { method: string; path: string; body?: unknown } | null;
  /** Always false here: this package keeps no answer cache. */
  cached: false;
  /** sha256 (hex) of the answer's bytes as delivered: what the receipt's responseSha256 covers (null when the response gave no bytes). */
  bodySha256: string | null;
  /** The answer's bytes as delivered, for a receipt verifier's body check. Not enumerable, so serializing the result leaves them out. */
  readonly body: Uint8Array | null;
}

/** The hooks of an @x402/core x402Client the signing guard registers on. */
export interface X402ClientLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerPolicy(policy: (x402Version: number, accepts: any[]) => any[]): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onBeforePaymentCreation(hook: (context: any) => Promise<void | { abort: true; reason: string }>): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onAfterPaymentCreation(hook: (context: any) => Promise<void>): unknown;
}

/** The names of the four meta tools. */
export type Agent402ToolName = "agent402_find" | "agent402_route" | "agent402_call" | "agent402_about";

/** A framework-agnostic tool: a JSON Schema and a plain async execute. `Answer` is what `execute` resolves to. */
export interface Agent402ToolSpec<Answer = unknown, Name extends Agent402ToolName = Agent402ToolName> {
  name: Name;
  description: string;
  parametersJsonSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /** Resolves to the tool's answer; with `returnErrors`, to a ToolErrorResult when the call fails. */
  execute(input: Record<string, unknown>): Promise<Answer>;
}

// The error family: every failure of a tool call is an Agent402Error with a
// stable `code` (SpendingLimitError, WalletRequiredError, InsufficientFundsError,
// BadInputError, UnknownToolError, ServerError and the rest).
export * from "./errors.js";
/** What a credits key can do right now. */
export interface CreditsBalance {
  valid: boolean;
  reason: "not-set" | "malformed" | "unknown" | "disabled" | "refunded" | null;
  balanceUsd: number | null;
  message: string;
  balancePage: string;
  details: Record<string, unknown> | null;
}
/** Whether a credits key works and what is left on it: `creditsKey`, else AGENT402_CREDITS_KEY. Free. */
export function creditsBalance(opts?: { creditsKey?: string | null; baseUrl?: string; fetchImpl?: FetchLike; timeoutMs?: number }): Promise<CreditsBalance>;
import type { ToolErrorResult } from "./errors.js";

/** Tempo's dollar tokens, the currencies an MPP tempo challenge is priced in. */
export const TEMPO_DOLLAR_TOKENS: readonly string[];
/** The USD value of one MPP charge challenge ({ method, intent, request }), or null when it cannot be priced. */
export function mppChallengeUsd(challenge: { method?: string; intent?: string; request?: string }): number | null;
/** The default per-call ceiling in USD (agent402-client's default). */
export const DEFAULT_MAX_PER_CALL_USD: number;
/** The largest proof-of-work difficulty, in bits, this package solves. */
export const MAX_POW_DIFFICULTY: number;
/** The largest answer, in bytes, a tool call reads; a larger one is refused with code RESPONSE_TOO_LARGE. */
export const MAX_ANSWER_BYTES: number;

type WithReceipt = Agent402ToolOptions & { withReceipt: true; returnErrors?: false };
type WithReceiptOrError = Agent402ToolOptions & { withReceipt: true; returnErrors: true };
type OtherToolName = Exclude<Agent402ToolName, "agent402_call">;
/** One of the four specs by its name, for calling it yourself: with `withReceipt: true`, agent402_call resolves to a ToolCallWithReceipt. Each list keeps its own spending total, so with a daily cap take every tool from one agent402ToolSpecs() call. */
export function agent402ToolSpec(name: "agent402_call", opts: WithReceipt): Agent402ToolSpec<ToolCallWithReceipt, "agent402_call">;
export function agent402ToolSpec(name: "agent402_call", opts: WithReceiptOrError): Agent402ToolSpec<ToolCallWithReceipt | ToolErrorResult, "agent402_call">;
export function agent402ToolSpec<Name extends Agent402ToolName>(name: Name, opts?: Agent402ToolOptions): Agent402ToolSpec<unknown, Name>;
/** The four meta tools as framework-agnostic specs. */
export function agent402ToolSpecs(opts: WithReceipt): Array<Agent402ToolSpec<unknown, OtherToolName> | Agent402ToolSpec<ToolCallWithReceipt, "agent402_call">>;
export function agent402ToolSpecs(opts: WithReceiptOrError): Array<Agent402ToolSpec<unknown, OtherToolName> | Agent402ToolSpec<ToolCallWithReceipt | ToolErrorResult, "agent402_call">>;
export function agent402ToolSpecs(opts?: Agent402ToolOptions): Agent402ToolSpec[];

/** An OpenAI Agents SDK tool (from `tool()` in "@openai/agents"), typed loosely. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OpenAIAgentsTool = any;

/** The four meta tools for `new Agent({ tools })` (needs @openai/agents). */
export function agent402Tools(opts?: Agent402ToolOptions): Promise<OpenAIAgentsTool[]>;

export default agent402Tools;
