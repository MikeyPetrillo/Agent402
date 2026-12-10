// Type declarations for agent402-stream-tools. The runtime is index.js (plain ES modules,
// no dependencies); these declarations describe its public API. The
// framework objects it returns are typed loosely, so the declarations import
// nothing from the framework (an optional peer).

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Agent402ToolOptions {
  /** Default "https://agent402.tools". */
  baseUrl?: string;
  /** An x402-wrapped fetch that pays wallet-only tools. */
  fetch?: FetchLike;
  /** Plain fetch for unpaid lookups (default: the global fetch). */
  fetchImpl?: FetchLike;
  /**
   * Ceiling on what one paid call signs, in USD (default 5; 0, "off" or null
   * turns it off). With `x402Client` (recommended), the caps hold to the
   * amount signed, and every payment the call signs counts toward it. Without
   * it, a 402 that names an MPP challenge is held to that challenge's own
   * amount (and to every option the 402 names), and an x402-only 402 is
   * refused before any payment is sent (a SpendingLimitError with
   * `reason: "x402-client-required"`); turn the caps off to pay through
   * `fetch` alone.
   */
  maxPerCallUsd?: number | string | null;
  /** Opt-in rolling 24-hour total of what paid calls sign, in USD. Like `maxPerCallUsd`, it needs `x402Client`. */
  dailyLimitUsd?: number | null;
  /**
   * The @x402/core x402Client the payment fetch wraps (recommended). With a
   * cap set, the adapter reads each paid call's 402 itself, has this client
   * sign one payment inside the caps and sends the request with it through
   * `fetchImpl`. `fetch` is then used only for a 402 this client cannot pay
   * inside the caps and whose MPP challenges fit them.
   */
  x402Client?: X402ClientLike;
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

/** A framework-agnostic tool: a JSON Schema and a plain async execute. */
export interface Agent402ToolSpec {
  name: "agent402_find" | "agent402_route" | "agent402_call" | "agent402_about";
  description: string;
  parametersJsonSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  execute(input: Record<string, unknown>): Promise<unknown>;
}

/** Thrown before anything is paid when a spending cap refuses a call. */
export interface SpendingLimitError extends Error {
  name: "SpendingLimitError";
  code: "SPENDING_LIMIT";
  limit: "maxPerCallUsd" | "dailyLimitUsd";
  slug: string;
  priceUsd?: number;
  cap?: number;
  spent?: number;
  /** What the call had already signed when a later payment was refused. */
  signedUsd?: number;
  /** Set when a cap is on, no `x402Client` was passed and the 402 named no MPP challenge: the call was refused unpaid. */
  reason?: "x402-client-required";
}

/** Tempo's dollar tokens, the currencies an MPP tempo challenge is priced in. */
export const TEMPO_DOLLAR_TOKENS: readonly string[];
/** The USD value of one MPP charge challenge ({ method, intent, request }), or null when it cannot be priced. */
export function mppChallengeUsd(challenge: { method?: string; intent?: string; request?: string }): number | null;
/** The default per-call ceiling in USD (agent402-client's default). */
export const DEFAULT_MAX_PER_CALL_USD: number;
/** The largest proof-of-work difficulty, in bits, this package solves. */
export const MAX_POW_DIFFICULTY: number;

/** The four meta tools as framework-agnostic specs. */
export function agent402ToolSpecs(opts?: Agent402ToolOptions): Agent402ToolSpec[];

/** An AI SDK tool (from `tool()` in "ai"), typed loosely. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AiSdkTool = any;

/** The four meta tools keyed by name, the shape `generateText({ tools })` takes (needs ai and zod). */
export function agent402Tools(opts?: Agent402ToolOptions): Promise<Record<Agent402ToolSpec["name"], AiSdkTool>>;

export default agent402Tools;
