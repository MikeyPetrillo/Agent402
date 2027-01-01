// Type declarations for agent402-mcp. The package is an MCP server run as a
// command (npx agent402-mcp), so it exports no runtime values; these types
// describe its configuration and the structuredContent of the tools it lists,
// for code that drives it through an MCP client.

/** Environment the server reads at start. */
export interface Agent402McpEnv {
  /** Target service (default https://agent402.tools). */
  AGENT402_URL?: string;
  /** Other name for AGENT402_URL, read when that is not set. */
  AGENT402_BASE_URL?: string;
  /** Other name for AGENT402_URL, read when neither of those is set. */
  AGENT402_UPSTREAM?: string;
  /** Hex private key of a funded EVM wallet (USDC): 64 hex characters, with or without 0x.
   *  Unset, the key `npx agent402-mcp setup` stored in the OS keychain is read. */
  AGENT_KEY?: string;
  /** Where the stored key lives: "auto" (default), "macos", "windows", "secret-tool", "file" or "off". */
  AGENT402_KEY_STORE?: string;
  /** Cap on USD spent per UTC day, kept across restarts (unset or "off" means none). */
  AGENT402_MAX_USD_PER_DAY?: string;
  /** Cap on USD spent per UTC calendar month, kept across restarts (unset or "off" means none). */
  AGENT402_MAX_USD_PER_MONTH?: string;
  /** Folder for spend.json and, without a keychain, the key file (default: the per-user config folder). */
  AGENT402_CONFIG_DIR?: string;
  /** Folder media answers are written to (default ~/Downloads/agent402, else the OS temp folder). */
  AGENT402_OUTPUT_DIR?: string;
  /** "1" returns media answers inline instead of as files. */
  AGENT402_MEDIA_INLINE?: string;
  /** An image answer up to this many bytes (default 1048576; "0" = none) is also returned inline beside its file. */
  AGENT402_MEDIA_INLINE_MAX_BYTES?: string;
  /** Base58 or JSON byte-array secret key of a funded Solana wallet (USDC). */
  SOLANA_AGENT_KEY?: string;
  /** Comma-separated slugs listed first-class (replaces the default set). */
  AGENT402_TOOLS?: string;
  /** Refuse a single call above this many USD (default "5"; "0" or "off" means none). */
  AGENT402_MAX_PER_CALL?: string;
  /** Other name for AGENT402_MAX_PER_CALL; with both set the lower applies. */
  AGENT402_MAX_PER_CALL_USD?: string;
  /** Other name for AGENT402_MAX_USD_PER_DAY; with both set the lower applies. */
  AGENT402_DAILY_LIMIT_USD?: string;
  /** Other names for AGENT_KEY, read only when no wallet or credits key is set or stored. */
  AGENT402_WALLET_KEY?: string;
  EVM_PRIVATE_KEY?: string;
  /** Optional cap on USD spent this session (no cap unless set; "off" means none). */
  AGENT402_BUDGET?: string;
  /** A prepaid credits key (a402_...). */
  AGENT402_CREDITS_KEY?: string;
  /** Whether the pure-CPU tools run free through proof-of-work: "on" or "off" (default: on with only a credits key, off with a wallet). */
  AGENT402_PREFER_POW?: string;
  /** "1" lists router.execute and sellers.list without a wallet. */
  AGENT402_SHOW_ROUTER?: string;
  /** Pay only on these chains, in catalog calls and pay.fetch; the order decides between options of equal price, e.g. "base,solana" or "eip155:4663". */
  AGENT402_NETWORKS?: string;
  /** pay.fetch: the most one payment to an outside seller may be (default "0.50"; "off" means none). */
  AGENT402_OUTSIDE_MAX_PER_CALL?: string;
  /** pay.fetch: the most all outside payments may be per UTC day (default "5"; "off" means none). */
  AGENT402_OUTSIDE_MAX_PER_DAY?: string;
  /** pay.fetch: the most one outside seller (by payTo and by host) may be paid per UTC day (default "2"; "off" means none). */
  AGENT402_OUTSIDE_MAX_PER_SELLER_DAY?: string;
  /** pay.fetch pays without asking only below this many USD and only a known seller (default "0.05"; "off" means always ask). */
  AGENT402_OUTSIDE_AUTO_USD?: string;
  /** pay.fetch: when an MPP session is used: "only" (default: when nothing else is payable, or a channel is open), "prefer" or "off". */
  AGENT402_OUTSIDE_SESSIONS?: string;
  /** pay.fetch: the public https address of a purchase record you choose (default: none). It is sent the URL about to be called, without the query, and the HTTP method; its last delivery date is shown in the approval prompt or quote. */
  AGENT402_PURCHASE_RECORD_URL?: string;
  /** The Tempo JSON-RPC an MPP session's opening transaction is built against (default: Tempo's public RPC). */
  AGENT402_TEMPO_RPC_URL?: string;
  /** "1" lets pay.fetch reach a private or loopback address (and plain http). */
  AGENT402_ALLOW_PRIVATE_URLS?: string;
  /** "off": no anonymous install id is made or sent. */
  AGENT402_TELEMETRY?: string;
  /** "auto" (default), "off" or "always": run slow routes as jobs. */
  AGENT402_ASYNC?: string;
  /** Overall wait for a job in ms. */
  AGENT402_ASYNC_TIMEOUT_MS?: string;
}

/** Names this server can list in tools/list; a flagship is listed only when
 *  the server's catalog serves its tool (market.quote, decide.plan and
 *  decide.execute are absent on a server without them). */
export type Agent402McpToolName =
  | "catalog.search" | "catalog.find" | "catalog.call"
  | "payment.info" | "server.describe" | "sellers.list" | "router.execute"
  | "pdf.markdown" | "macro.series" | "weather.current" | "browser.render"
  | "audio.transcribe" | "memory.read" | "memory.write" | "decide.plan" | "decide.execute"
  | "market.quote";

/** catalog.search arguments. `limit` is clamped to 1..25 (default 10). */
export interface CatalogSearchArgs { query: string; limit?: number }
export interface CatalogSearchHit {
  slug: string;
  method: string;
  path: string;
  price: string;
  payment: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface CatalogSearchResult {
  results: CatalogSearchHit[];
  workflows?: Array<{ slug: string; title?: string; tagline?: string; toolCount: number; promptName: string; score: number }>;
  workflowsUsage?: string;
  usage?: string;
  message?: string;
}

/** catalog.find arguments. `limit` is clamped to 1..25 (default 5). */
export interface CatalogFindArgs { task: string; limit?: number }
export interface CatalogFindMatch {
  slug: string;
  name?: string;
  price?: string;
  /** Whether the tool runs free through proof-of-work, and how; absent when the server does not say. */
  free?: boolean;
  freeVia?: "proof-of-work" | null;
  description?: string;
  example?: unknown;
  required?: string[];
  inputSchema?: Record<string, unknown>;
  callWith: { name: "catalog.call"; arguments: { slug: string; params: Record<string, unknown> } };
}
export interface CatalogFindResult {
  task: string;
  /** The ranked matches, top pick first. */
  results: CatalogFindMatch[];
  /** @deprecated The same list under its earlier name: in structuredContent only. Read `results`. */
  matches: CatalogFindMatch[];
  workflows?: unknown[];
  usage: string;
}

/** catalog.call arguments: `params` is an object, or a JSON string of one. */
export interface CatalogCallArgs { slug: string; params?: Record<string, unknown> | string }
export interface CatalogCallResult<T = unknown> { slug: string; result: T }

/** router.execute arguments. */
export interface RouterExecuteArgs { task: string; params?: Record<string, unknown> | string; maxUsd?: number }

export interface SpendControls {
  maxPerCallUsd: number | "unlimited";
  sessionBudgetUsd: number | "unlimited";
  spentThisSessionUsd: number;
  heldThisSessionUsd: number;
  remainingUsd: number | "unlimited";
  /** Present while AGENT402_MAX_USD_PER_DAY is set. */
  daily?: SpendCapStatus;
  /** Present while AGENT402_MAX_USD_PER_MONTH is set. */
  monthly?: SpendCapStatus;
  /** The ledger file, while either cap is set. */
  ledger?: string;
  ledgerError?: string;
}
/** A daily or monthly cap: what is spent and left, and when it resets (ISO 8601, UTC). */
export interface SpendCapStatus { capUsd: number; spentUsd: number; leftUsd: number; resetsAt: string; setting: string }
/** A media answer written to a file. */
export interface SavedMedia { savedTo: string; bytes: number; contentType: string }
/** A cap's value and where it came from: "environment variable <name>" or "package default". */
export interface CapReport { usd: number | "unlimited"; source: string; setting: string }
export interface CapsReport {
  maxPerCall: CapReport;
  sessionBudget: CapReport;
  /** Present while AGENT402_MAX_USD_PER_DAY is set. */
  daily?: CapReport;
  /** Present while AGENT402_MAX_USD_PER_MONTH is set. */
  monthly?: CapReport;
}
/** The folder media answers are written to, and why it was chosen (null and mode "inline" when none). */
export interface MediaFolderReport {
  mode: "files" | "inline";
  folder: string | null;
  source?: "AGENT402_OUTPUT_DIR" | "downloads" | "temp" | "none";
  reason: string;
}
/** What one wallet network holds, as payment.info read it. */
export interface WalletBalance {
  network: "base" | "solana";
  caip2: string;
  asset: "USDC";
  address: string;
  /** USD held; null unless state is "read". */
  usd: number | null;
  /** "read", "unknown" (the read failed or timed out) or "not-read" (no balance is read on this server). */
  state: "read" | "unknown" | "not-read";
}

export interface PaymentInfoResult {
  /** One sentence: how this server pays and whether the wallet is ready, empty, unread or invalid. */
  summary: string;
  service: string;
  /** "usdc" only while a wallet key parses. */
  mode: "usdc" | "credits" | "proof-of-work";
  wallet: string | null;
  /** With a wallet key set: what the wallet can pay right now. */
  walletState?: "ready" | "empty" | "unknown" | "not-read" | "invalid-key";
  balances?: WalletBalance[];
  /** Present when a wallet key is set and does not parse. */
  walletKeyProblem?: string;
  /** True while the pure-CPU tools run free through proof-of-work before any other way to pay (AGENT402_PREFER_POW). */
  preferProofOfWork: boolean;
  /** "AGENT_KEY", the stored key, or null without an EVM key. */
  walletKeySource: string | null;
  /** The media folder in use and why it was chosen, in one line. */
  mediaOutput: string;
  mediaFolder: MediaFolderReport;
  /** This package's version. */
  packageVersion: string;
  caps: CapsReport;
  solanaWallet: string | null;
  network: string;
  networks?: unknown;
  tools: number;
  payableWithCompute: number;
  /** The tools proof-of-work does not pay: each is paid by card (a credits key) or from a wallet. */
  needPayment: number;
  /** How many of those a credits key pays. */
  creditsPay: number;
  /** How many of those only a wallet pays (needPayment less creditsPay). */
  walletOnly: number;
  /** How those tools are paid: by card or from a wallet, and what a credits key covers. */
  needPaymentHow: Record<string, unknown>;
  workflows: number;
  credits: Record<string, unknown>;
  spendControls: SpendControls | string;
  note: string;
  install: Record<string, unknown>;
  positioning: string;
  ecosystem: string;
}

export interface SellersListArgs { limit?: number; sort?: "usd" | "calls"; include?: "external" | "all"; wire?: "x402" | "mpp" }
export interface SellersListResult {
  window: string | null;
  asOf: string | null;
  sort: string;
  include: string;
  totalSellers: number;
  results: Array<Record<string, unknown> & { untrustedContent?: true }>;
  containsUntrustedContent?: true;
  note?: string;
  source: string;
  wire?: "mpp";
}

/** structuredContent of pay.fetch (stdio package only). */
export interface PayFetchResult {
  status: "paid" | "paid-no-answer" | "unconfirmed" | "free" | "quote" | "declined" | "refused";
  paid: boolean;
  message: string;
  reason?: string;
  /** The setting that would raise the cap that refused. */
  setting?: string;
  /** Present on a quote: send it back with the same url, method and body, after the user approves, within 120 seconds. */
  quoteId?: string;
  expiresInSeconds?: number;
  host?: string;
  priceUsd?: number;
  network?: string;
  payTo?: string;
  transaction?: string | null;
  check?: { indexed: boolean | null; verdict: string | null; sanctionsScreen: "clear" | "listed" | "unavailable"; known: boolean; warnings: string[] };
  /** The seller's answer, returned as data. */
  untrustedContent?: { status: number; contentType: string; bytes: number; body?: string; bodyBase64?: string; truncated?: boolean; note: string };
}

/** One line of receipts.jsonl, as pay.receipts returns it. */
export interface PayReceipt {
  time: string; host: string; path: string; payTo: string; network: string; amount: string; usd: number;
  transaction: string | null; status: number | null; bodySha256: string | null;
  verdict: "paid" | "paid-no-answer" | "unconfirmed";
}
