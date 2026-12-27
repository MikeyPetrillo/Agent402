// Type declarations for agent402-tollbooth/edge: the gate built on Web Crypto
// and the Fetch API (Cloudflare Workers, Next.js middleware, Deno, Bun).

import type { ReplayStore, StatsSink } from "./index.js";
export type { ReplayStore, StatsSink } from "./index.js";

export interface EdgeTollboothConfig {
  price?: string;
  payTo?: string | null;
  network?: string;
  asset?: string;
  pow?: boolean;
  /** true: a charged client must pay; no proof-of-work is offered (default false). */
  paymentRequired?: boolean;
  powDifficulty?: number;
  /** Stable HMAC secret for proof-of-work tokens (required on the edge). */
  secret?: string;
  /** Single-use replay backend (for example a KV wrapper). */
  store?: ReplayStore;
  /** Verifies a USDC payment: (request, requirements) => boolean. Without it no USDC quote is offered. */
  verifyX402?: ((request: Request, requirements: unknown) => boolean | Promise<boolean>) | null;
  /** Stop waiting for verifyX402 after this many ms (default 10000); its `signal` is aborted and the client is told the outcome is not known. */
  verifyTimeoutMs?: number;
  /** MPP's `evm` method on the same verifier (default on while the USDC quote is live).
   *  The edge gate does not settle Tempo: it mints no `tempo/charge` challenge in any
   *  token (USDC.e, pathUSD or OUSD). Use the Node middleware (`createTollbooth` with
   *  `tempo`) to be paid on Tempo. */
  mpp?: boolean;
  mppAssetAddress?: string;
  mppAssetName?: string;
  mppRealm?: string;
  botUserAgents?: string[];
  /** Which groups of AI agents the list charges (default "training+search"). Not together with `botUserAgents`. */
  preset?: "training" | "training+search" | "all";
  /** User-agent tokens charged on top of that list: an array or a comma list. */
  chargeAgents?: string[] | string;
  /** true: chargeAgents may name search engines, link previews and monitors. By default those are refused. */
  chargeKnownFree?: boolean;
  /** User-agent tokens exempt from the charge in every mode: an array or a comma list. A free entry wins over a charge entry. */
  freeAgents?: string[] | string;
  /** Who pays: "bots" (default), "all", or "strict" (listed bots and anything that is not a browser, a search engine, a link preview or a monitor). */
  mode?: "bots" | "all" | "strict";
  /** Paths an empty-User-Agent GET or HEAD reads free in "bots" and "strict" modes (a health check), matched exactly on the raw request path with the query aside; a path with a "%" escape or a "." or ".." segment never matches. Default ["/healthz", "/health"]; [] for none. */
  healthPaths?: string[] | string;
  /** Paths every client reads free with GET or HEAD, in every mode: an array or a comma list (default DEFAULT_FREE_PATHS). [] or "off" for none. */
  freePaths?: string[] | string;
  charge?: (request: Request) => boolean;
  free?: (request: Request) => boolean;
  resourceBaseUrl?: string;
  /** Watch only. "true" and "false" as text are read too; a value that is no yes or no watches, and is logged. */
  observe?: boolean | string;
  statsSink?: StatsSink;
  /** How many unmatched non-browser user-agents the stats show: default 20, at most 100; 0 keeps none. */
  agentTopN?: number | string;
  /** What the 402 says. Unset: a sentence naming what this gate takes. */
  message?: string;
  /** Things an operator should know, carried in the stats as `notices`. */
  notices?: string[];
  /** Called when payments keep failing (five in a row), at most once an hour. Off unless set. */
  onPaymentAlert?: (alert: { text: string; failures: number; since: string; last: string; reason: string }) => unknown;
  /** true: an option this version does not read is a warning. By default it throws. */
  allowUnknown?: boolean;
}

/** Returns a 402 Response when the client must pay, or null to let it through. */
export interface EdgeTollbooth {
  (request: Request): Promise<Response | null>;
  observe: boolean;
  /** Whether the gate would charge this request (no count is taken). */
  shouldCharge(request: Request): boolean;
  pow: EdgeProofOfWork | null;
  freePaths: string[];
  notices: string[];
  /** The mode in force. */
  mode: "bots" | "all" | "strict";
  rails: { pow: boolean; x402: boolean; mpp: boolean; tempo: boolean };
  /** Set by edgeGateFromEnv: the configuration problems found (empty when all is well). */
  problems?: string[];
  /** Set by edgeGateFromEnv: whether the settings asked for observe mode. */
  observeRequested?: boolean;
  /** The user-agent lists in force: what the list charges, and who is exempt. */
  agents: { charged: string[]; free: string[]; preset: "training" | "training+search" | "all" | null };
  stats(): Record<string, unknown>;
  snapshot(): Promise<Record<string, unknown>>;
  flush(): Promise<void>;
}

export interface EdgeProofOfWork {
  difficulty: number;
  challenge(resource: string): Promise<Record<string, unknown>>;
  verify(solution: string, resource: string): Promise<unknown>;
}

export function createEdgeTollbooth(config?: EdgeTollboothConfig): EdgeTollbooth;
export function createEdgePow(opts: { secret: string; difficulty?: number; ttlMs?: number; store?: ReplayStore }): EdgeProofOfWork;
export function memorySink(seed?: Record<string, unknown>): StatsSink;
export function kvStatsSink(kv: unknown, opts?: { bucket?: string; ttlSeconds?: number }): StatsSink;
export function httpStatsSink(url: string, opts?: { token?: string; batchMs?: number; fetchImpl?: typeof fetch; allowInsecure?: boolean }): StatsSink;
/** The default health paths an empty-User-Agent check reads free. */
export const DEFAULT_HEALTH_PATHS: readonly string[];
/** The paths every client reads free unless `freePaths` says otherwise. */
export const DEFAULT_FREE_PATHS: readonly string[];
/** A stats object for a page anyone can read: the unmatched user-agent rows are left out. */
export function publicStats(stats: Record<string, unknown>): Record<string, unknown>;
/** What a 402 says by default, from what the gate takes. */
export function describe402(rails: { pow: boolean; paid: boolean; asset?: string }): string;
/** True for the deploy template's placeholder secret (any value starting "change-me"). */
export function isPlaceholderSecret(secret: unknown): boolean;
/** The edge gate from TOLLBOOTH_* settings, for a runtime that cannot refuse to start: with a configuration
 *  problem it serves every request and charges nothing (observe behavior), logs the problem and lists it in `gate.problems`. */
export function edgeGateFromEnv(
  env?: Record<string, unknown>,
  opts?: {
    store?: ReplayStore;
    atomicStore?: boolean;
    requireAtomicStore?: boolean;
    statsSink?: StatsSink;
    canTakePayment?: boolean;
    checkNames?: boolean;
    /** Problems the caller found itself: with one, the gate observes. */
    problems?: string[];
    options?: EdgeTollboothConfig;
    log?: (message: string) => void;
  },
): EdgeTollbooth;
