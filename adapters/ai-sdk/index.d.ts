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
   * Ceiling on one paid call in USD (default 5; 0, "off" or null turns it off).
   * While a cap is set, a paid call first sends the same request unpaid and
   * the caps are checked, before the payment fetch runs, against the dearest
   * payment option its 402 asks; a 402 that cannot be priced is refused.
   * Without `x402Client`, the caps bound that quoted amount; with it, the
   * amount that is signed.
   */
  maxPerCallUsd?: number | string | null;
  /** Opt-in rolling 24-hour total for paid calls, in USD: each call counts its quoted amount, or with `x402Client` the amount signed. */
  dailyLimitUsd?: number | null;
  /**
   * The @x402/core x402Client the payment fetch wraps. With a cap set, a
   * guard is registered on it once: it drops every payment option it cannot
   * price or that asks more than the caps leave, aborts before signing when
   * the selected one does, and records the signed amount against
   * dailyLimitUsd.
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
}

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
