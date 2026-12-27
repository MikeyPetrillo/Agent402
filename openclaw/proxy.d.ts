// Type declarations for agent402-model-provider/proxy: the local OpenAI- and
// Anthropic-compatible proxy that pays each call.
import type { RouteTable } from "./models.js";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const DEFAULT_UPSTREAM: string;
/** The names the gateway address is set under, in the order they are read. */
export const URL_NAMES: readonly string[];
/** The gateway address: `option`, else the first of URL_NAMES that is set, else the hosted service; `from` says which. */
export function resolveUpstream(option?: string | null, opts?: { from?: string; env?: Record<string, string | undefined> }): { upstream: string; from: string; conflict: string };
/** A request that got no answer, as an Error that names the address, why, and what to check. */
/** Whether a key from the environment or a stored file may be used at `upstream`, an address from a flag or the plugin config: only at the hosted service or an address the environment names. */
export function envKeysGoTo(upstream?: string | null, opts?: { env?: Record<string, string | undefined> }): boolean;
export function noAnswerError(e: unknown, upstream: string): Error;
/** ": it has a space or a line break inside it" for a pasted key with one, else "". */
export function keySpaceNote(key: unknown): string;
export const PKG_VERSION: string;
export const MESSAGES_UPSTREAM_PATH: string;
/** The gateway's Responses route per tier. */
export const RESPONSES_PATH_BY_TIER: Readonly<Record<string, string>>;
/** The model id a client can name in place of one: "default". */
export const DEFAULT_MODEL_ALIAS: "default";
/** The route "default" names, or null when no listed model fits a coding agent's prompt. */
export function defaultRoute(table: RouteTable): import("./models.js").Agent402Route | null;

export interface ProxyOptions {
  /** Default "https://agent402.tools". */
  upstream?: string;
  /** A prepaid credits key (a402_...). */
  creditsKey?: string | null;
  /** An x402-paying fetch for wallet payment. */
  payFetch?: (FetchLike & { x402Client?: unknown }) | null;
  /** The @x402/core x402Client the payment fetch wraps (else payFetch.x402Client); the caps are enforced on what it signs. With a cap set and no client, paid calls are refused. */
  x402Client?: unknown;
  /** Per-call cap on the signed amount in USD (default 5); 0 or "off" removes it. */
  maxPerCallUsd?: number | string | null;
  /** Daily cap (UTC day) on the signed total in USD (default none); 0 or "off" removes it. */
  dailyLimitUsd?: number | string | null;
  /** A file (0600) that keeps the day's signed total across restarts; null keeps it in memory. */
  spendFile?: string | null;
  /** Plain fetch (tests inject one). */
  fetch?: FetchLike;
  /** 0 = an ephemeral port. */
  port?: number;
  /** Default 127.0.0.1 (loopback only: anyone who can reach the port spends the key). */
  host?: string;
  /** Pre-loaded routes; else read from the upstream. */
  routes?: RouteTable | null;
  /** "metered" (default): explicit models pay per-request quotes; "flat": home tiers. */
  pricing?: "metered" | "flat";
  log?: (message: string) => void;
}

export interface RunningProxy {
  baseUrl: string;
  port: number;
  mode: "credits" | "x402" | "unpaid";
  upstream: string;
  pricing: "metered" | "flat";
  stats(): { requests: number; forwarded: number; errors: number; startedAt: string };
  /** The caps in force (Infinity = off). */
  caps: { perCallUsd: number; dailyUsd: number };
  /** True when a cap is set and no x402 client was handed over: paid calls are refused. */
  refusingPaid: boolean;
  /** The day's signed total in USD. */
  signedTodayUsd(): number;
  /** The model id the "default" alias names, or null. */
  defaultModel(): string | null;
  /** Reread /v1/models; resolves to the model count. */
  refreshModels(): Promise<number>;
  close(): Promise<void>;
}

/** A credits key as people paste it: the spaces and quotes around it and a leading "Bearer" are dropped. */
export function cleanCreditsKey(raw: unknown): string;
/** Whether a value has a credits key's form. */
export function isCreditsKeyForm(key: unknown): boolean;
export function startProxy(opts?: ProxyOptions): Promise<RunningProxy>;
export function loadRoutes(upstream: string, fetchImpl?: FetchLike, opts?: { pricing?: "metered" | "flat" }): Promise<RouteTable>;
/** An upstream refusal carrying an x402 offer, in the OpenAI error shape; null for any other body. */
export function refusalAsOpenAIError(status: number, doc: unknown): { error: { message: string; type: string; code: string | null }; [key: string]: unknown } | null;
/** The same refusal in the Anthropic error shape; null for any other body. */
export function refusalAsAnthropicError(status: number, doc: unknown): { type: "error"; error: { type: string; message: string }; [key: string]: unknown } | null;
