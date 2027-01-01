// Type declarations for agent402-function-calling. The runtime is index.js (plain ES modules on
// agent402-client); these declarations describe its public API.
import type { Agent402, FetchLike } from "agent402-client";

export interface Agent402ToolOptions {
  /** Default "https://agent402.tools". */
  baseUrl?: string;
  /** Exactly these catalog tools instead of the default set (catalog_search, catalog_find, catalog_call and the flagship tools). */
  slugs?: string[];
  /** Every catalog tool instead of the default set (opt-in: a long list; many model hosts cap or degrade above 128 tools). */
  fullCatalog?: boolean;
  /** Only compute-payable tools (they run free). Left out: false for a `slugs` list with a credits key or a wallet set, true for one with neither, true for `fullCatalog`; the default set keeps its flagships unless true is passed. */
  freeOnly?: boolean;
  /** An @x402/fetch-wrapped fetch that pays paid tools from a wallet over x402; pass `x402Client` with it while a cap is set. */
  fetch?: FetchLike;
  /** Spending caps passed to agent402-client: one paid call (default 5; 0 or "off" turns it off). */
  maxPerCallUsd?: number | string | null;
  /** Rolling 24-hour total for paid calls (opt-in). */
  dailyLimitUsd?: number | null; // left out: AGENT402_MAX_USD_PER_DAY
  /** Rolling 24-hour total per seller host (opt-in). */
  maxPerHostUsd?: number | null;
  /** The @x402/core x402Client the fetch wraps, so the caps hold on the payment that is signed. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  x402Client?: any;
  /** An mppx client (Mppx.create from mppx/client) or any signer with createCredential(response): MPP charges are paid under the caps (needed for MPP while a cap is set; agent402-client 0.15.0 or later). */
  mppClient?: { createCredential(response: Response): Promise<string> | string };
  /**
   * A prepaid credits key (`a402_...`) that pays most paid tools, those
   * on Agent402's own services, with no wallet. Unset, AGENT402_CREDITS_KEY is
   * read when no wallet option (`fetch`, `x402Client`, `mppClient`) is passed;
   * `null` reads neither. Whitespace is trimmed; any other malformed value
   * throws a TypeError. The spending caps apply to credits calls too.
   */
  creditsKey?: string | null;
  /**
   * Resolve every tool call to `{ result, receipt, paymentResponse }`: the
   * answer, the Agent402-Receipt header of the delivered answer (a compact
   * JWS, checked with agent402-client's verifyReceipt; null when the server
   * signed none) and the decoded x402 settlement (null on another rail).
   * Default false: a call resolves to the answer alone.
   */
  withReceipt?: boolean;
  /**
   * true: a tool call that fails resolves to a `ToolErrorResult`
   * (`{ ok: false, error: { code, message, nextStep, ... } }`) in place of
   * throwing, so the model reads what went wrong and what to do. A wrong
   * argument still throws. Default false: a failed call throws an
   * Agent402Error.
   */
  returnErrors?: boolean;
  /**
   * What to do when a slug named in `slugs` is left out of the list: the
   * catalog has no such tool, it is paid and no way to pay is set, or only a
   * credits key is set and the tool takes a wallet only. "warn" (default) prints
   * one line naming each slug and why, "throw" throws (UnknownToolError or
   * WalletRequiredError, with `dropped`), "ignore" says nothing. The returned
   * `dropped` lists them either way.
   */
  onDroppedSlug?: "warn" | "throw" | "ignore";
}

export type ExecuteOptions = Omit<Agent402ToolOptions, "slugs" | "freeOnly" | "fullCatalog" | "onDroppedSlug">;

/** A slug named in `slugs` that is not in the returned list, and why. */
export interface DroppedSlug {
  slug: string;
  reason: "unknown" | "wallet-required";
  /** The sentence the warning prints. */
  detail: string;
}

/** Runs a tool by its tool name (or slug) and resolves to its JSON answer. The input is passed as the model gave it (a framework types it `unknown`); a failed call throws an Agent402Error, or with `returnErrors` resolves to a ToolErrorResult. */
export type Agent402Execute = (name: string, args?: unknown) => Promise<unknown>;

/** An OpenAI Chat Completions function tool. */
export interface OpenAIFunctionTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** Agent402 tools in the OpenAI function-calling shape, the client, and an executor. */
export function agent402Tools(opts?: Agent402ToolOptions): Promise<{ client: Agent402; tools: OpenAIFunctionTool[]; execute: Agent402Execute; dropped: DroppedSlug[]; responsesTools: OpenAIResponsesFunctionTool[] } & LoopHelpers>;

/** An OpenAI Responses API function tool: the shape `responses.create({ tools })` takes. */
export interface OpenAIResponsesFunctionTool {
  type: "function";
  name: string;
  description: string | null;
  parameters: Record<string, unknown>;
  strict: boolean;
}
/** Chat Completions function tools as Responses API function tools (`strict: false`). */
export function toResponsesTools(tools: ReadonlyArray<OpenAIFunctionTool>): OpenAIResponsesFunctionTool[];
/** A tool message answering one Chat Completions tool call. */
export interface ToolMessage { role: "tool"; tool_call_id: string; content: string }
/** A Responses API input item answering one `function_call` item. */
export interface FunctionCallOutput { type: "function_call_output"; call_id: string; output: string }
/** The helpers of an OpenAI tool loop. None throws for a call that fails, or for arguments that are not JSON: the failure is the content (a ToolErrorResult as JSON). */
export interface LoopHelpers {
  /** Chat Completions: run one function tool call and resolve to the tool message that answers it. */
  toolMessage(call: { id: string; type?: string; function: { name: string; arguments: string } }): Promise<ToolMessage>;
  /** Chat Completions: run every function tool call of an assistant message, in order. A tool call of another type is skipped. */
  toolMessages(message: { tool_calls?: ReadonlyArray<{ id: string; type: string }> | null }): Promise<ToolMessage[]>;
  /** Responses API: run one `function_call` item and resolve to its `function_call_output` item. */
  functionCallOutput(item: { type?: string; call_id: string; name: string; arguments: string }): Promise<FunctionCallOutput>;
  /** Responses API: run every `function_call` item of a response (or of its `output` array), in order. Other items are skipped. */
  functionCallOutputs(response: { output: ReadonlyArray<{ type: string }> } | ReadonlyArray<{ type: string }>): Promise<FunctionCallOutput[]>;
}
/** The loop helpers for an `execute` built another way (agent402Execute); with `tools`, `responsesTools` too. */
export function loopHelpers(execute: Agent402Execute): LoopHelpers;
export function loopHelpers(execute: Agent402Execute, tools: ReadonlyArray<OpenAIFunctionTool>): LoopHelpers & { responsesTools: OpenAIResponsesFunctionTool[] };

/** `agent402Tools` under the name of what it returns: the toolkit `{ tools, execute, client }`. The same function. */
export const agent402Toolkit: typeof agent402Tools;

/** An executor for a tool list built another way. */
export function agent402Execute(opts?: ExecuteOptions): Agent402Execute;

export default agent402Tools;
/** The tool count above which a fullCatalog list is named on stderr. */
export const WHOLE_CATALOG_WARN_AT: number;
/** The three catalog tools every default set carries. */
export const CATALOG_TOOL_NAMES: readonly string[];
/** The hosted connector's flagship tools, by catalog slug: the rest of the default set (those the catalog lists). */
export const FLAGSHIP_SLUGS: readonly string[];
// The error family of agent402-client: every failure of a tool call is an
// Agent402Error with a stable `code`, the same classes the client throws.
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, AsyncJobPendingError, toolErrorResult, creditsBalance } from "agent402-client";
export type { Agent402ErrorCode, CreditsBalance, ToolErrorResult } from "agent402-client";
