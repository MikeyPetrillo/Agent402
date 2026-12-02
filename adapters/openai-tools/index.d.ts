// Type declarations for agent402-function-calling. The runtime is index.js (plain ES modules on
// agent402-client); these declarations describe its public API.
import type { Agent402, FetchLike } from "agent402-client";

export interface Agent402ToolOptions {
  /** Default "https://agent402.tools". */
  baseUrl?: string;
  /** Only these slugs (recommended: every tool is a definition the model reads). */
  slugs?: string[];
  /** Only the tools that run free with proof of work (default true). */
  freeOnly?: boolean;
  /** An x402- or MPP-wrapped fetch that pays wallet-only tools. */
  fetch?: FetchLike;
  /** Spending caps passed to agent402-client: one paid call (default 5; 0 or "off" turns it off). */
  maxPerCallUsd?: number | string | null;
  /** Rolling 24-hour total for paid calls (opt-in). */
  dailyLimitUsd?: number | null;
  /** Rolling 24-hour total per seller host (opt-in). */
  maxPerHostUsd?: number | null;
  /** The @x402/core x402Client the fetch wraps, so the caps hold on the payment that is signed. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  x402Client?: any;
}

export type ExecuteOptions = Omit<Agent402ToolOptions, "slugs" | "freeOnly">;

/** Runs a tool by its tool name (or slug) and resolves to its JSON answer. */
export type Agent402Execute = (name: string, args?: Record<string, unknown>) => Promise<unknown>;

/** An OpenAI Chat Completions function tool. */
export interface OpenAIFunctionTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** Agent402 tools in the OpenAI function-calling shape, the client, and an executor. */
export function agent402Tools(opts?: Agent402ToolOptions): Promise<{ client: Agent402; tools: OpenAIFunctionTool[]; execute: Agent402Execute }>;

/** `agent402Tools` under the name of what it returns: the toolkit `{ tools, execute, client }`. The same function. */
export const agent402Toolkit: typeof agent402Tools;

/** An executor for a tool list built another way. */
export function agent402Execute(opts?: ExecuteOptions): Agent402Execute;

export default agent402Tools;
/** The tool count above which a list built without `slugs` is named on stderr. */
export const WHOLE_CATALOG_WARN_AT: number;
