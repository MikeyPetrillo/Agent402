// Type declarations for agent402-tollbooth/init: the `init` command that
// writes a config file for one site, and the pieces the CLI reads it back with.

/** The file `init` writes when no --out is given. */
export declare const DEFAULT_CONFIG_FILE: "tollbooth.env";
/** The stats file `init` names when no --stats-file is given. */
export declare const DEFAULT_STATS_FILE: "tollbooth-stats.json";
/** Where a listed gate serves its discovery document. */
export declare const DISCOVERY_PATH: "/.well-known/x402";
/** The index registration endpoint the `init` output names. */
export declare const INDEX_REGISTER_URL: string;
/** User-agent tokens of an index's paywall probe and router, charged on a listed gate. */
export declare const LISTING_AGENT_TOKENS: readonly string[];
/** The preset `init` writes for a new site when --preset is not given. */
export declare const INIT_DEFAULT_PRESET: "training+search";

/** The CAIP-2 id of a network name ("base", "polygon", ...) or a raw eip155 id; null when unknown. */
export declare function networkId(name?: string | null): string | null;

/** `init` options, keyed by flag name without the leading dashes. */
export interface InitOptions {
  upstream?: string;
  "public-url"?: string;
  payto?: string;
  price?: string;
  network?: string;
  facilitator?: string;
  mode?: "bots" | "all" | "strict" | string;
  port?: string | number;
  list?: string;
  /** Which groups of AI agents the list charges: training, training+search or all. */
  preset?: "training" | "training+search" | "all" | string;
  /** Skip the read of the site's robots.txt after the file is written. */
  "no-robots-check"?: boolean;
  /** Comma list of user-agent tokens to charge on top of the default list. */
  "charge-agents"?: string;
  /** Comma list of user-agent tokens exempt from the charge (free wins over charge). */
  "free-agents"?: string;
  /** Comma list of paths every client reads free ("off" for none). */
  "free-paths"?: string;
  /** Let --charge-agents name search engines, link previews and monitors. */
  "charge-known-free"?: boolean;
  /** A file the counts and the record of payments are kept in, so they survive a restart
   *  (default tollbooth-stats.json; "off" for none). */
  "stats-file"?: string;
  /** Write an observe-mode config: count, charge nothing. */
  observe?: boolean;
  /** A charged agent must pay: no proof-of-work is offered (needs payto). */
  "payment-required"?: boolean;
  out?: string;
  force?: boolean;
}

/** Parse `init` flags (--name value pairs); an unknown flag throws. */
export declare function parseInitArgs(argv: readonly string[]): InitOptions;

/** A config as KEY=VALUE pairs, in file order. */
export type ConfigEntries = Array<[string, string]>;

/** The validated config for one site; throws an Error naming the bad option. */
export declare function buildInitConfig(
  opts?: InitOptions,
  secrets?: { secret?: string; adminToken?: string },
): { entries: ConfigEntries; listPaths: string[] };

/** The config file's text. */
export declare function renderConfig(entries: ConfigEntries): string;

/** Parse KEY=VALUE lines; only TOLLBOOTH_* keys and PORT are read. */
export declare function parseConfig(text: string): Record<string, string>;

/** Load a config file into `env`, never over a key it already holds. Returns the keys set. */
export declare function loadConfigInto(path: string, env?: Record<string, string | undefined>, opts?: { warn?: (note: string) => void }): string[];

/** What a config file's text says: its settings; a sentence, with the line number, for each line that would be missed;
 *  and names that are left alone but look like a setting. */
export declare function readConfig(text: string, opts?: { allowUnknown?: boolean }): { values: Record<string, string>; problems: string[]; notes: string[] };

export interface DiscoveryResource {
  resource: string;
  method: "GET";
  description: string;
  price: string;
  accepts: Array<{ scheme: "exact"; network: string | null; price: string; payTo: string; asset: string }>;
}

/** The discovery document a listed gate serves at /.well-known/x402. */
export declare function discoveryDocument(opts: {
  base: string;
  paths: string[];
  price: string;
  network?: string;
  payTo: string;
  asset?: string;
  description?: string;
}): { x402Version: 2; name: string; origin: string; resources: DiscoveryResource[] };

/** Write a secrets file as 0600 (an existing one is made 0600 on its open
 *  descriptor; replaced only with `force`), refusing a symbolic link at the path. */
export declare function writeSecretFile(path: string, data: string, options?: { force?: boolean; label?: string }): void;

/** `init`: write the file. Returns its path, the lines to print and the entries written. */
export declare function runInit(
  argv: readonly string[],
  deps?: {
    cwd?: string;
    write?: (path: string, data: string, options: { mode: number; force: boolean; label: string }) => void;
    exists?: (path: string) => boolean;
  },
): { path: string; lines: string[]; entries: ConfigEntries; robotsCheck: boolean };

/** The agents a robots.txt allows by name (never "*"; a group that closes the whole site is left out). */
export declare function robotsAllowedAgents(text: string): string[];
/** Of those, the ones a gate with these settings charges. */
export declare function robotsConflicts(text: string, settings?: { mode?: string; preset?: string; chargeAgents?: string | string[]; freeAgents?: string | string[] }): string[];
/** Fetch a site's robots.txt, bounded in time and size; resolves to its text or an error word. */
export declare function readRobots(origin: string, options?: { fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<{ url: string; text?: string; error?: string }>;
/** The lines `init` prints about agents the site's robots.txt allows by name and the config charges; empty when there are none. */
export declare function robotsAdvice(entries: ConfigEntries, options?: { fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<string[]>;
