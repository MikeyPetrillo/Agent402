// Type declarations for agent402-tollbooth/init: the `init` command that
// writes a config file for one site, and the pieces the CLI reads it back with.

/** The file `init` writes when no --out is given. */
export declare const DEFAULT_CONFIG_FILE: "tollbooth.env";
/** Where a listed gate serves its discovery document. */
export declare const DISCOVERY_PATH: "/.well-known/x402";
/** The index registration endpoint the `init` output names. */
export declare const INDEX_REGISTER_URL: string;
/** User-agent tokens of an index's paywall probe and router, charged on a listed gate. */
export declare const LISTING_AGENT_TOKENS: readonly string[];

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
export declare function loadConfigInto(path: string, env?: Record<string, string | undefined>): string[];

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
): { path: string; lines: string[]; entries: ConfigEntries };
