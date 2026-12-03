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
   * turns it off). Every payment the call signs counts toward it. The caps
   * are enforced on the amount signed, so they need `x402Client`: while a cap
   * is set, a paid call without it is refused (SpendingLimitError) before the
   * payment fetch runs. Set this to 0 or "off", with dailyLimitUsd unset, to
   * turn the caps off.
   */
  maxPerCallUsd?: number | string | null;
  /** Opt-in rolling 24-hour total of what paid calls sign, in USD (needs `x402Client`, like maxPerCallUsd). */
  dailyLimitUsd?: number | null;
  /**
   * The @x402/core x402Client the payment fetch wraps. With a cap set, a
   * guard is registered on it once: it drops every payment option it cannot
   * price or that asks more than the caps leave (less what the call already
   * signed), aborts before signing when the selected one does, checks the
   * signed payload before it is sent, and records what each call signed.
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
  /** "x402Client-required" when a cap is set and no x402Client was passed. */
  reason?: "x402Client-required";
  priceUsd?: number;
  cap?: number;
  spent?: number;
  /** What the call had already signed when a later payment was refused. */
  signedUsd?: number;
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
