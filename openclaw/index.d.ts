// Type declarations for agent402-model-provider, the OpenClaw model provider
// plugin. The runtime is index.js (plain ES modules); these declarations
// describe its public API. The x402 packages it can pay with are optional
// peers and are typed loosely here.
import type { ProxyOptions, RunningProxy } from "./proxy.js";
import type { OpenClawModel } from "./models.js";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The plugin's config block in OpenClaw. */
export interface Agent402PluginConfig {
  walletKey?: string;
  creditsKey?: string;
  /** Ceiling on one paid call in USD (default 5); 0 or "off" turns it off. */
  maxPerCallUsd?: number | string;
  /** Daily cap (UTC day) on the signed total in USD; off unless set (the `start` command defaults it to 10). 0 or "off" turns it off. */
  dailyLimitUsd?: number | string;
  allowUncappedPayments?: boolean | string;
  baseRpc?: string;
  port?: number;
  upstream?: string;
  pricing?: "metered" | "flat";
}

/** One accept of an x402 402 answer. */
export interface PaymentAccept {
  scheme?: string;
  network?: string;
  asset?: string;
  amount?: string;
  maxAmountRequired?: string;
  maxTimeoutSeconds?: number;
  [key: string]: unknown;
}

export interface KnownAsset { asset: string; decimals: number; symbol: string; name?: string; version?: string }
export const KNOWN_ASSETS: Readonly<Record<string, KnownAsset[]>>;
export const MAX_VALIDITY_SECONDS: number;
/** The base-unit amount the signer of `x402Version` signs for one accept, or null. */
export function acceptAmount(accept: PaymentAccept, x402Version?: number): string | null;
/** The USD value of one accept over the known decimals of its asset, or null. */
export function acceptUsd(accept: PaymentAccept, x402Version?: number): number | null;
/** Why a created payment payload stays redeemable too long, or null. */
export function signedValidityProblem(paymentPayload: unknown, opts?: { maxSeconds?: number; nowMs?: number }): string | null;
/** Why a signed payment does not match the priced option or the cap, or null. */
export function signedPaymentProblem(paymentPayload: unknown, requirements: PaymentAccept, x402Version: number, cap?: number): Promise<string | null>;

/** Whether a value reads as a key, a recovery phrase or an address, so it is never printed. */
export function readsAsKey(value: unknown): boolean;
/** Whether the value of a folder setting reads as a key or an address set in the wrong place. */
export function looksMisplaced(value: unknown): boolean;
/** Why a folder setting cannot be used, said without its value, or "". */
export function folderSettingProblem(name: string, value: unknown): string;
/** Keep values that read as keys out of what `streams` print (default: stdout and stderr). */
export function hideKeyLikePaths(values: unknown[], streams?: Array<{ write: (...args: any[]) => boolean }>): void;
/** What is wrong with AGENT402_HOME or AGENT402_OPENCLAW_HOME, or "". */
export function homeProblem(env?: Record<string, string | undefined>): string;
/** An RPC error in one line of at most 200 characters, without the address in `rpc`. */
export function rpcErrorText(e: unknown, rpc?: string): string;

export const STATE_DIR: () => string;
export const CREDITS_KEY_FILE: () => string;
export const WALLET_KEY_FILE: () => string;
/** The harness-neutral config directory: AGENT402_HOME, else %APPDATA%\agent402 on Windows, else $XDG_CONFIG_HOME/agent402, else ~/.config/agent402. */
export function CONFIG_DIR(env?: Record<string, string | undefined>, platform?: string): string;
export const CONFIG_WALLET_KEY_FILE: () => string;
export const SPEND_FILE: () => string;
/** Generate a fresh spending key into `file` (0600, never overwriting); null when viem is not installed. */
export function createWalletFile(file: string): Promise<{ address: string; file: string; created: boolean } | null>;
export function resolveWalletKey(pluginConfig?: Agent402PluginConfig): string | null;
export function cleanCreditsKey(raw: unknown): string;
export function isCreditsKeyForm(key: unknown): boolean;
export function resolveCreditsKey(pluginConfig?: Agent402PluginConfig): string | null;
/** The sentence to print when a key from the environment or a stored file is not used at pluginConfig.upstream, an address the environment does not name; "" when none is held back. */
export function heldKeysNotice(pluginConfig?: Agent402PluginConfig, from?: string): string;

export const USDC_BASE: string;
export const BASE_CAIP2: string;
export const DEFAULT_BASE_RPC: string;
export const PERMIT2_READY_MIN: bigint;
/** The default per-call ceiling in USD. */
export const DEFAULT_MAX_PER_CALL_USD: number;
export function uncappedAcknowledged(pluginConfig?: Agent402PluginConfig): boolean;
/** Kept for callers of earlier releases; always false. */
export const uncappedRefused: () => false;
/** The daily cap the `start` command applies by default (USD). */
export const DEFAULT_DAILY_LIMIT_USD: number;
/** The daily cap in USD: the configured value, else `fallback` (Infinity = off). */
export function dailyLimitUsd(pluginConfig?: Agent402PluginConfig, fallback?: number): number;
/** A one-line warning when the configured daily cap does not parse, else null. */
export function dailyLimitProblem(pluginConfig?: Agent402PluginConfig): string | null;
/** The per-call ceiling in USD; Infinity when turned off. */
export function maxPerCallUsd(pluginConfig?: Agent402PluginConfig): number;
/** A one-line warning when the configured ceiling does not parse, else null. */
export function maxPerCallProblem(pluginConfig?: Agent402PluginConfig): string | null;
/** Which accept to pay; throws (nothing signed) when it is over the ceiling or cannot be priced. */
export function selectAccept(accepts: PaymentAccept[], opts?: { preferUpto?: boolean; maxUsd?: number; x402Version?: number }): PaymentAccept | undefined;
export function uptoReady(allowance: unknown): boolean;
/** An x402-paying fetch for the configured wallet key, or null (no key, or the optional x402 packages are missing). */
export function resolvePayFetch(pluginConfig?: Agent402PluginConfig, log?: (message: string) => void): Promise<(FetchLike & { x402Client: unknown; walletAddress: string }) | null>;

/** The OpenClaw provider registration. */
export interface Agent402Provider {
  id: string;
  label: string;
  docsPath: string;
  aliases: string[];
  envVars: string[];
  readonly models: { baseUrl: string; api: "openai-completions"; models: OpenClawModel[] };
  auth: unknown[];
}
export function buildProvider(opts?: { port?: number }): Agent402Provider;
export function startProxy(opts?: ProxyOptions): Promise<RunningProxy>;

/** The OpenClaw plugin object (its loader calls register). */
export interface Agent402Plugin {
  id: string;
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  register(api: any): void;
}
export const plugin: Agent402Plugin;
export default plugin;
