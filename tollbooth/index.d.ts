// Type declarations for agent402-tollbooth (the Node/Express entry). The
// runtime is index.js (plain ES modules, no dependencies); edge.d.ts types
// the Fetch-API gate at "agent402-tollbooth/edge".

/** The request shape the gate reads (an Express or node:http request). */
export interface TollboothRequest {
  headers: Record<string, string | string[] | undefined>;
  method?: string;
  url?: string;
  originalUrl?: string;
  protocol?: string;
  get?(name: string): string | undefined;
  [key: string]: any;
}
/** The response shape the gate writes: a node:http ServerResponse, or an
 *  Express response (whose status() and json() are used when present). */
export interface TollboothResponse {
  statusCode?: number;
  setHeader(name: string, value: string | number | readonly string[]): unknown;
  end?(chunk?: unknown): unknown;
  status?(code: number): TollboothResponse;
  json?(body: unknown): unknown;
  [key: string]: any;
}
export type NextFunction = (err?: unknown) => void;
export type Middleware = (req: TollboothRequest, res: TollboothResponse, next: NextFunction) => unknown;

/** Shared single-use record for solved proof-of-work tokens. */
export interface ReplayStore {
  claim(token: string, expiresAtMs: number): boolean | Promise<boolean>;
}

/** Durable counters (sinks.js). */
export interface StatsSink {
  /** True when the sink stores per-agent count fields ("agent:<kind>:<name>") and returns `agents` from snapshot(). */
  agentFields?: boolean;
  incr(field: string, n?: number): void;
  snapshot(): Record<string, unknown> | Promise<Record<string, unknown>>;
  flush?(): void | Promise<void>;
}

export interface TempoSplit { recipient: string; amount: string }
export interface TempoOptions {
  apiKey: string;
  recipient: string;
  /** One token to offer: a TIP-20 address or a name (`usdc`, `pathusd`, `ousd`). */
  currency?: string;
  /** The tokens to offer, one challenge each, in order: addresses or names.
   *  With neither this nor `currency` set the gate offers USDC.e then OUSD. */
  currencies?: string[];
  splits?: TempoSplit[];
  decimals?: number;
  chainId?: number;
  apiBaseUrl?: string;
  rpcUrl?: string;
}

export interface TollboothConfig {
  /** Advertised price per request (default "$0.001", or TOLLBOOTH_PRICE). */
  price?: string;
  /** Wallet for the x402 quote (enables the USDC rail). */
  payTo?: string | null;
  /** x402 network (default "base"). */
  network?: string;
  /** Stablecoin symbol in the quote (default "USDC"). */
  asset?: string;
  /** The free proof-of-work rail (default true). */
  pow?: boolean;
  /** Payment strictness (default false, or TOLLBOOTH_PAYMENT_REQUIRED). false: a charged client is asked to pay and is
   *  also offered the proof-of-work, so it can pass by solving it in place of paying. true: a charged client must pay;
   *  no proof-of-work is offered or accepted. */
  paymentRequired?: boolean;
  powDifficulty?: number;
  powSecret?: string;
  /** Shared single-use record for solved proof-of-work tokens and Tempo credentials.
   *  Unset: this process's memory, with one start-up warning when a stable secret is set.
   *  "memory": the same in-memory record, stated on purpose for a one-process deploy (no warning). */
  replayStore?: ReplayStore | "memory";
  /** User-agent substrings to charge (default: the preset's agents). Not together with `preset`. */
  botUserAgents?: string[];
  /** Which groups of AI agents the list charges: "training" (training crawlers and bulk collection tools),
   *  "training+search" (those and AI search indexers) or "all" (those and user-triggered fetchers).
   *  Default TOLLBOOTH_PRESET or "training+search"; "all" is the same agents as AI_BOTS. */
  preset?: AgentPreset;
  /** User-agent tokens charged on top of that list: an array or a comma list (default TOLLBOOTH_CHARGE_AGENTS). */
  chargeAgents?: string[] | string;
  /** true (or TOLLBOOTH_CHARGE_KNOWN_FREE=true): chargeAgents may name search engines, link previews and monitors.
   *  By default a token that one of them sends ("bot", "Googlebot") is refused. */
  chargeKnownFree?: boolean;
  /** User-agent tokens exempt from the charge in every mode: an array or a comma list (default TOLLBOOTH_FREE_AGENTS).
   *  A free entry wins over a charge entry. A User-Agent is the client's own word, so anyone who sends a free token passes. */
  freeAgents?: string[] | string;
  /** Who pays: "bots" (default), "all", or "strict" (listed bots and anything that is not a browser, a search engine, a link preview or a monitor). */
  mode?: "bots" | "all" | "strict";
  /** Paths an empty-User-Agent GET or HEAD reads free in "bots" and "strict" modes (a health check), matched exactly on the raw request path with the query aside; a path with a "%" escape or a "." or ".." segment never matches. Default ["/healthz", "/health"]; [] for none. */
  healthPaths?: string[] | string;
  /** Paths every client reads free with GET or HEAD, in every mode: an array or a comma list (default DEFAULT_FREE_PATHS,
   *  or TOLLBOOTH_FREE_PATHS). A "*" stands for part of one path segment; an entry ending "/*" covers a folder.
   *  [] or "off" for none. */
  freePaths?: string[] | string;
  charge?: (req: TollboothRequest) => boolean;
  free?: (req: TollboothRequest) => boolean;
  /** Legacy verify-only USDC check. One that takes the payment itself should throw the service's reason when it fails:
   *  the gate reads from it whether the money may have moved. */
  verifyX402?: (req: TollboothRequest, requirements: unknown) => boolean | Promise<boolean>;
  /** Stop waiting for a payment check after this many ms (default TOLLBOOTH_VERIFY_TIMEOUT_MS or 10000). */
  verifyTimeoutMs?: number;
  /** Stop waiting for a settlement after this many ms; the client is told the outcome is not known (default TOLLBOOTH_SETTLE_TIMEOUT_MS or 20000). */
  settleTimeoutMs?: number;
  /** An @x402/express paymentMiddleware(...) that owns verify and settle. */
  x402?: Middleware | null;
  /** Accept MPP clients too (default true when x402 is set). */
  mpp?: boolean;
  mppSecret?: string;
  mppNetworks?: number[] | "all";
  /** Native MPP on Tempo, or null to turn it off. */
  tempo?: TempoOptions | null;
  resourceBaseUrl?: string;
  adaptive?: boolean;
  adaptivePerBit?: number;
  maxDifficulty?: number;
  /** Watch only: classify and count, never 402. "true" and "false" as text are read as the CLI reads them; a value that is no yes or no (or nothing at all) watches, and is logged. */
  observe?: boolean | string;
  statsSink?: StatsSink;
  /** A file the counts, the record of payments and the payments still waiting for an answer are kept in, so they
   *  survive a restart or a crash (or TOLLBOOTH_STATS_FILE). One process per file. */
  statsFile?: string;
  /** How many unmatched non-browser user-agents the stats show: default 20 (or TOLLBOOTH_AGENT_TOP_N), at most 100; 0 keeps none. */
  agentTopN?: number | string;
  /** How many payments the record keeps, for at most 90 days (0 to 5000, default 500; 0 keeps none). Env TOLLBOOTH_PAYMENT_LOG. */
  paymentLog?: number | string;
  /** Called when payments keep failing (five in a row), at most once an hour. Off unless set. */
  onPaymentAlert?: (alert: PaymentAlert) => unknown;
  /** An address the same object is sent to (POST, JSON). Env TOLLBOOTH_ALERT_WEBHOOK. Off unless set. */
  alertWebhook?: string;
  /** What the 402 says. Unset: a sentence naming what this gate takes (a payment, a proof-of-work, or both). */
  message?: string;
  /** true (or TOLLBOOTH_ALLOW_UNKNOWN=true): an option or a TOLLBOOTH_* variable this version does not read is a
   *  warning. By default an unknown option throws, and so does a TOLLBOOTH_* variable one or two letters from a real setting. */
  allowUnknown?: boolean;
}

/** Said while payments keep failing (`stats().alert`, `onPaymentAlert`). */
export interface PaymentAlert { text: string; failures: number; since: string; last: "refused" | "unavailable" | "unknown" | "page"; reason: string }

/** What became of an agent's requests: each is in one part. `free`: an agent nobody charges (in `days` only). */
export type AgentParts = Partial<Record<"watched" | "asked" | "solved" | "paid" | "notServed" | "freeFile" | "free", number>>;

/** Per-agent counts in a stats snapshot: aggregate only, names cleaned and bounded. */
export interface AgentCounts {
  /** Listed agents the settings charge, by list entry. */
  charged: Record<string, number>;
  /** Payments that settled, by agent. Left out on a public page. */
  paid?: Record<string, number>;
  /** What became of the requests in `charged`, by agent. */
  split: Record<string, AgentParts>;
  /** The last 14 days (UTC), by day and agent. */
  days: Record<string, Record<string, AgentParts>>;
  /** Known AI agents the settings leave free, by list entry. */
  notCharged: Record<string, number>;
  /** Agents the gate leaves free by design, by list entry: search engines, link previews, monitors. */
  known: { search: Record<string, number>; preview: Record<string, number>; monitor: Record<string, number> };
  /** Non-browser user-agents no list entry matches, most requests first, at most topN: the product name read
   *  from the user-agent (`label`) and the text as it was sent, cut to 120 characters (`userAgent`). */
  unmatched: Array<{ label: string; userAgent: string; count: number }>;
  /** True on stats made for a public page: the unmatched rows are left out (their requests are in `unmatchedOther`). */
  unmatchedHidden?: boolean;
  /** Requests from unmatched user-agents not in `unmatched`. */
  unmatchedOther: number;
  topN: number;
}

export interface ProofOfWork {
  difficulty: number;
  challenge(resource: string, difficulty?: number): Record<string, unknown>;
  verify(solution: string, resource: string): unknown;
  [key: string]: unknown;
}

export interface Tollbooth extends Middleware {
  shouldCharge(req: TollboothRequest): boolean;
  pow: ProofOfWork | null;
  observe: boolean;
  /** The user-agent lists in force: what the list charges, and who is exempt. */
  agents: { charged: string[]; free: string[]; preset: AgentPreset | null };
  /** The free paths in force. */
  freePaths: string[];
  /** Free the sitemaps a robots.txt names (its text): exact .xml, .xml.gz and .txt paths, at most 20, in place of an
   *  earlier call's. Answers the paths. The CLI proxy does this by itself. */
  freeSitemaps(robotsText: string): string[];
  /** Whether a charged client must pay (no proof-of-work on offer). */
  paymentRequired: boolean;
  /** What this gate takes from a charged client. */
  rails: { pow: boolean; x402: boolean; mpp: boolean; mppNetworks: number[] | "all"; tempo: boolean };
  /** Things an operator should know, shown with the stats. */
  notices: string[];
  /** The mode in force. */
  mode: "bots" | "all" | "strict";
  /** In-process counters (sync). */
  stats(): Record<string, unknown>;
  /** The same counters for a page anyone can read: no user-agent text a visitor sent. */
  publicStats(): Record<string, unknown>;
  /** The record of payments, newest first. Private: it names wallets. Not part of stats(). */
  payments(limit?: number): PaymentRow[];
  /** The owner's own word on a payment whose outcome is "unknown", by its row's id. "settled": the same payment gets
   *  its page when it is sent again. "not taken": it may be tried again. "unknown" takes your mark back,
   *  as long as it bought no page since. Throws when there is no such open payment. */
  markPayment(id: string, outcome: "settled" | "not taken" | "unknown"): PaymentRow;
  /** What is wrong with the stats file, or "". */
  statsFileProblem(): string;
  /** Counters from the durable sink. */
  snapshot(): Promise<Record<string, unknown>>;
  flush(): Promise<void>;
  /** Write the stats file a last time and let go of it, before another gate is started on the same file.
   *  A process that exits does this by itself. */
  close(): Promise<void>;
}

export function createTollbooth(config?: TollboothConfig): Tollbooth;
/** One payment. A field that is not known is left out. */
export interface PaymentRow {
  /** Names the payment for markPayment(). */
  id?: string;
  at: string;
  outcome: "settled" | "unknown" | "refused" | "not taken";
  agent?: string;
  path?: string;
  amount?: string;
  payer?: string;
  transaction?: string;
  network?: string;
  rail?: string;
  note?: string;
  /** "yes" on an "unknown" row that is only the payment service's word: it says the payment was used before, and this
   *  gate has no record of sending it. At most 50 of these are kept. */
  unproven?: string;
  /** Set while the outcome is the owner's own mark (markPayment). */
  marked?: string;
}
export interface ProxyOptions {
  /** Largest request body in bytes; a larger one is answered 413. Default 0: no limit, bodies are streamed. */
  maxBody?: number;
  /** The address visitors use. Unset: each request's own Host. */
  publicUrl?: string;
  /** The Host the site is sent. "auto" (default): the public one when the upstream is a private name, else the upstream's own. */
  upstreamHost?: "auto" | "public" | "upstream";
  /** HTML shown to a browser when the site does not answer (502, 504). Unset: a plain page. Other clients get JSON. */
  errorPage?: string;
  /** Whether the peer is a proxy of yours whose X-Forwarded-* headers are true. Default: the Express app's `trust proxy`. */
  isTrusted?: (req: TollboothRequest) => boolean;
}
export interface TollboothProxy {
  (req: TollboothRequest, res: TollboothResponse): Promise<void>;
  /** Relays a WebSocket to the site, ungated: `server.on("upgrade", proxy.upgrade)`. */
  upgrade(req: TollboothRequest, socket: any, head: any): void;
  readonly sendsPublicHost: boolean;
}
export function createProxy(upstream: string, opts?: ProxyOptions): TollboothProxy;
/** Remove client-forgeable trust headers from a request in place: the gate's own signals always, and the forwarding, client-address and scheme headers (X-Forwarded-For among them) unless the peer is a proxy the app's `trust proxy` setting trusts. The middleware calls it on every request. */
export function stripInboundTrustHeaders(req: TollboothRequest): void;
export function x402VerifierFromExpress(paymentMiddleware: Middleware, opts?: { timeoutMs?: number }): (req: TollboothRequest, opts?: Record<string, unknown>) => Promise<unknown>;
export function tempoFromEnv(env?: Record<string, string | undefined>): TempoOptions | null;
export function buildCliX402Middleware(env?: Record<string, string | undefined>, options?: { cwd?: string }): Promise<Middleware | null>;
/** The optional settlement packages the CLI loads, and the command that installs them. */
export const X402_PEERS: readonly string[];
export const X402_PEERS_INSTALL: string;
/** `replayStore: MEMORY_REPLAY` ("memory"): the in-memory single-use record, stated on purpose for a one-process deploy. */
export const MEMORY_REPLAY: "memory";
/** Load optional peers from this package's install tree, else from `cwd` (default: the working directory). */
export function loadPeers(specs: readonly string[], options?: { cwd?: string }): Promise<{ from: "package" | "cwd"; modules: any[] }>;
export const CLI_NETWORKS: Readonly<Record<string, string>>;

export const AI_BOTS: string[];
/** The groups AI_BOTS divides into: training crawlers and bulk collection tools, AI search indexers, user-triggered fetchers. */
export const AI_TRAINING_BOTS: string[];
export const AI_SEARCH_BOTS: string[];
export const AI_USER_FETCHERS: string[];
export type AgentPreset = "training" | "training+search" | "all";
export const AGENT_PRESETS: Readonly<Record<AgentPreset, readonly string[]>>;
/** The agents a preset charges (unset: "training+search"); throws on an unknown name. */
export function presetAgents(name?: string | null): readonly string[];
/** The default health paths an empty-User-Agent check reads free. */
export const DEFAULT_HEALTH_PATHS: readonly string[];
export function makeBotMatcher(list?: string[]): (userAgent?: string) => boolean;
/** The same match, answering which entry matched (the first in list order) or null. */
export function makeBotFinder(list?: string[]): (userAgent?: string) => string | null;
/** Read user-agent tokens from an array or a comma list; throws on an entry under 3 or over 100 characters. */
export function parseAgentList(value?: string | readonly string[] | null, label?: string): string[];
/** The lists a gate uses: the base list plus chargeAgents, and freeAgents (free wins over charge). */
export function resolveAgentLists(options?: { botUserAgents?: string[]; preset?: string; chargeAgents?: string[] | string; chargeKnownFree?: boolean; freeAgents?: string[] | string }): { charged: string[]; free: string[] };
export function createPow(opts?: { difficulty?: number; secret?: string; ttlMs?: number; replayStore?: ReplayStore; store?: ReplayStore }): ProofOfWork;
export function leadingZeroBits(buf: Uint8Array): number;

export function memorySink(seed?: Record<string, unknown>): StatsSink;
export function kvStatsSink(kv: unknown, opts?: { bucket?: string; ttlSeconds?: number }): StatsSink;
export function httpStatsSink(url: string, opts?: { token?: string; batchMs?: number; fetchImpl?: typeof fetch; allowInsecure?: boolean }): StatsSink;
export function sqliteReplayStore(db: unknown, opts?: { table?: string; pruneEveryMs?: number }): ReplayStore;
export function redisReplayStore(client: unknown, opts?: { prefix?: string }): ReplayStore;

export const DEFAULT_MPP_CHAIN_IDS: number[];
export function challengesFromPaymentRequired(paymentRequiredHeader: string, opts?: { secretKey?: string; realm?: string; chainIds?: number[] | "all" }): string[] | null;
export function translateCredential(authorizationHeader: string, opts?: { secretKey?: string }): unknown;
export function receiptFromPaymentResponse(paymentResponseHeader: string): string | null;

export const TEMPO_MAINNET_CHAIN_ID: number;
export const TEMPO_USDC_E: string;
export const TEMPO_PATHUSD: string;
export const TEMPO_OUSD: string;
export interface TempoToken { readonly name: string; readonly label: string; readonly address: string; readonly decimals: number }
/** The Tempo dollar tokens `currency` and `currencies` take by name. */
export const TEMPO_TOKENS: readonly TempoToken[];
/** What a gate offers with no currency set: USDC.e, then OUSD. */
export const TEMPO_DEFAULT_CURRENCIES: readonly string[];
/** A token name becomes its address; anything else is kept as written. */
export function resolveTempoToken(entry: string): string;
export function toBaseUnits(price: string | number, decimals?: number): bigint;
export function tempoConfig(cfg?: Partial<TempoOptions>): unknown;
export function mintTempoChallenges(args: { price: string; realm: string; secretKey: string; tempo: unknown }): unknown;
export function parseTempoCredential(authorizationHeader: string): unknown;
export function checkTempoBinding(credential: unknown, args: { secretKey: string; realm: string; price: string; tempo: unknown; now?: number }): unknown;
export function tempoRelay(tempo: unknown): unknown;

/** Classic search engine crawlers, link preview fetchers and monitors: free by design, shown in groups of their own in the stats. */
export const SEARCH_ENGINE_BOTS: string[];
export const LINK_PREVIEW_BOTS: string[];
export const MONITOR_BOTS: string[];
export const KNOWN_FREE_GROUPS: Readonly<Record<"search" | "preview" | "monitor", readonly string[]>>;
/** The paths every client reads free unless `freePaths` says otherwise. */
export const DEFAULT_FREE_PATHS: readonly string[];
/** Read a free-path list from an array or a comma list ("off" for none; unset for the default); throws on an entry that is not a path. */
export function parseFreePaths(value?: string | readonly string[] | null, label?: string): string[];
/** Whether a raw request path is one of the free paths (a path with a "%" escape, a backslash or a "." or ".." segment never is). */
export function makeFreePathMatcher(list?: readonly string[]): (rawPath: string) => boolean;
/** A stats object for a page anyone can read: the unmatched user-agent rows are left out. */
export function publicStats(stats: Record<string, unknown>): Record<string, unknown>;
/** The product name(s) a user-agent gives for itself, as a short label. */
export function agentLabel(userAgent: string): string;
/** An x402 v2 PAYMENT-REQUIRED header with its resource URL set to `url`. */
export function withPublicResource(header: string, url: string): string;
/** Every setting the tollbooth reads, and their names. */
export const SETTINGS: ReadonlyArray<{ env: string; where: string[]; help?: string; flag?: string }>;
export const KNOWN_ENV: readonly string[];
