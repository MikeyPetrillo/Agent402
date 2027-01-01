// Every setting the tollbooth reads, in one place.
//
// The CLI's --help is printed from this list, REFERENCE.md's settings tables
// are checked against it (features.test.js), and it is how a misspelt name is
// caught: an option or a TOLLBOOTH_* variable that is not here is refused,
// with the nearest name that is. `TOLLBOOTH_ALLOW_UNKNOWN=true` (option
// `allowUnknown: true`) turns the refusal into a warning, for a setting a
// later version reads or a variable of your own under the same prefix.
//
// No node:* imports: the edge gate and the Worker use this file too.
import { checksumAddress } from "./keccak.js";
import { TOKEN_CONTRACTS } from "./payments.js";

/**
 * `env`: the variable. `help`: its line in --help (every setting the CLI
 * reads has one). `flag`: the start-up flag that sets it. `where`: who reads it, any of
 * "cli" (the bundled proxy), "lib" (createTollbooth reads it from the
 * environment), "worker" (the stock Cloudflare Worker), "app" (your own code
 * reads it, as in REFERENCE.md's examples).
 */
export const SETTINGS = Object.freeze([
  { env: "TOLLBOOTH_UPSTREAM", where: ["cli", "worker"], help: "the site to proxy to (unset: a bare gate)" },
  { env: "TOLLBOOTH_CONFIG", where: ["cli"], flag: "--config", help: "a KEY=VALUE file to read settings from (--config; what init writes)" },
  { env: "TOLLBOOTH_SECRET", where: ["cli", "lib", "worker"], help: "a stable secret for proof-of-work tokens (openssl rand -hex 32)" },
  { env: "TOLLBOOTH_OBSERVE", where: ["cli", "lib", "worker"], flag: "--observe", help: "true: classify and count, charge nothing (--observe)" },
  { env: "TOLLBOOTH_PAYTO", where: ["cli", "lib"], help: "the wallet a USDC quote pays" },
  { env: "TOLLBOOTH_FACILITATOR_URL", where: ["cli"], help: "the x402 facilitator that settles it (needed with TOLLBOOTH_PAYTO)" },
  { env: "TOLLBOOTH_FACILITATOR_HEADERS", where: ["cli"], help: "a JSON object of auth headers sent to the facilitator" },
  { env: "TOLLBOOTH_CDP_API_KEY_ID", where: ["cli"], help: "a CDP API key id: settle through that facilitator, no URL needed" },
  { env: "TOLLBOOTH_CDP_API_KEY_SECRET", where: ["cli"], help: "the secret for that key" },
  { env: "TOLLBOOTH_PRICE", where: ["cli", "lib"], help: "the price per request (default $0.001)" },
  { env: "TOLLBOOTH_NETWORK", where: ["cli", "lib"], help: "the chain (default base)" },
  { env: "TOLLBOOTH_ASSET", where: ["cli", "lib"], help: "the asset in the quote (default USDC)" },
  { env: "TOLLBOOTH_PAYMENT_REQUIRED", where: ["cli", "lib"], flag: "--payment-required", help: "true: a charged agent must pay; proof-of-work is not offered (default false; --payment-required)" },
  { env: "TOLLBOOTH_MODE", where: ["cli", "lib"], help: "who pays: bots (default), all or strict" },
  { env: "TOLLBOOTH_PRESET", where: ["cli", "lib", "worker"], flag: "--preset", help: "which AI agents the list charges: training, training+search or all (default training+search; --preset)" },
  { env: "TOLLBOOTH_CHARGE_AGENTS", where: ["cli", "lib", "worker"], flag: "--charge-agents", help: "user-agent tokens to charge on top of the default list (comma list; --charge-agents)" },
  { env: "TOLLBOOTH_CHARGE_KNOWN_FREE", where: ["cli", "lib", "worker"], flag: "--charge-known-free", help: "true: TOLLBOOTH_CHARGE_AGENTS may name search engines, link previews and monitors (default false: refused; --charge-known-free)" },
  { env: "TOLLBOOTH_FREE_AGENTS", where: ["cli", "lib", "worker"], flag: "--free-agents", help: "user-agent tokens exempt from the charge; free wins over charge (comma list; --free-agents)" },
  { env: "TOLLBOOTH_FREE_PATHS", where: ["cli", "lib", "worker"], flag: "--free-paths", help: "paths every client reads free (default robots.txt, sitemaps, /.well-known/ and the like; off for none; --free-paths)" },
  { env: "TOLLBOOTH_HEALTH_PATHS", where: ["cli", "lib"], help: "paths an empty-User-Agent health check reads free (default /healthz,/health; off for none)" },
  { env: "TOLLBOOTH_RESOURCE_BASE", where: ["cli", "lib"], help: "the public address of the site, e.g. https://your-site.example (init --public-url)" },
  { env: "TOLLBOOTH_TRUST_PROXY", where: ["cli"], help: "addresses of your own proxy in front, whose X-Forwarded-* headers are believed (e.g. loopback,10.0.0.0/8; unset: none)" },
  { env: "TOLLBOOTH_UPSTREAM_HOST", where: ["cli"], help: "the Host the site is sent: auto (default), public or upstream" },
  { env: "TOLLBOOTH_MAX_BODY_BYTES", where: ["cli"], help: "answer 413 to a request body larger than this many bytes (unset: no limit)" },
  { env: "TOLLBOOTH_ERROR_PAGE", where: ["cli"], help: "an .html file of your own that people see when your site does not answer (unset: a plain page)" },
  { env: "TOLLBOOTH_ADMIN_TOKEN", where: ["cli", "worker"], help: "the token for the /__tollbooth dashboard and its stats (unset: public, counts by group only)" },
  { env: "TOLLBOOTH_STATS_TOKEN", where: ["cli", "worker", "app"], help: "the older name for a dashboard token (reads the stats; TOLLBOOTH_ADMIN_TOKEN wins)" },
  { env: "TOLLBOOTH_STATS_FILE", where: ["cli", "lib"], help: "a file the counts are kept in, so they survive a restart" },
  { env: "TOLLBOOTH_PAYMENT_LOG", where: ["cli", "lib"], help: "how many payments the record keeps, for at most 90 days (default 500, at most 5000, 0 for none)" },
  { env: "TOLLBOOTH_ALERT_WEBHOOK", where: ["cli", "lib"], help: "an address told (POST, JSON) when payments keep failing, at most once an hour (unset: the log and the dashboard only)" },
  { env: "TOLLBOOTH_AGENT_TOP_N", where: ["cli", "lib", "worker"], help: "how many unmatched user-agents the stats show (default 20, at most 100, 0 for none)" },
  { env: "TOLLBOOTH_POW_BITS", where: ["cli", "lib", "worker"], help: "proof-of-work difficulty in bits (default 18)" },
  { env: "TOLLBOOTH_ADAPTIVE", where: ["cli", "lib"], help: "true: raise the difficulty under load" },
  { env: "TOLLBOOTH_ADAPTIVE_PER_BIT", where: ["cli", "lib"], help: "one more bit per this many charged requests a minute (default 300)" },
  { env: "TOLLBOOTH_REPLAY_SQLITE", where: ["cli"], help: "a SQLite file every process shares as the single-use record" },
  { env: "TOLLBOOTH_REPLAY_STORE", where: ["cli", "lib"], help: "memory: one process serves this secret (no start-up warning)" },
  { env: "TOLLBOOTH_LIST_PATHS", where: ["cli"], help: "paths named at /.well-known/x402 while the gate settles payments" },
  { env: "TOLLBOOTH_MPP", where: ["cli", "lib"], help: "false: send no MPP challenge" },
  { env: "TOLLBOOTH_MPP_SECRET", where: ["cli", "lib"], help: "the secret for MPP challenge ids (default TOLLBOOTH_SECRET)" },
  { env: "TOLLBOOTH_MPP_NETWORKS", where: ["cli", "lib"], help: "chain ids an MPP challenge is sent on (default 8453,42220; or all)" },
  { env: "TOLLBOOTH_TEMPO_API_KEY", where: ["cli", "lib"], help: "a Tempo API key: switches on the native Tempo rail" },
  { env: "TOLLBOOTH_TEMPO_RECIPIENT", where: ["cli", "lib"], help: "the Tempo receive address (default TOLLBOOTH_PAYTO)" },
  { env: "TOLLBOOTH_TEMPO_CURRENCY", where: ["cli", "lib"], help: "tokens offered on Tempo (default usdc,ousd)" },
  { env: "TOLLBOOTH_TEMPO_SPLITS", where: ["cli", "lib"], help: "split recipients on Tempo, as address:amount pairs" },
  { env: "TOLLBOOTH_TEMPO_API_BASE", where: ["cli", "lib"], help: "the Tempo relay address (default https://api.tempo.xyz)" },
  { env: "TOLLBOOTH_TEMPO_RPC_URL", where: ["cli", "lib"], help: "the Tempo JSON-RPC for the confirm step (default https://rpc.tempo.xyz)" },
  { env: "TOLLBOOTH_VERIFY_TIMEOUT_MS", where: ["cli", "lib"], help: "stop waiting for a payment check after this long (default 10000)" },
  { env: "TOLLBOOTH_SETTLE_TIMEOUT_MS", where: ["cli", "lib"], help: "stop waiting for a settlement after this long; its outcome is then not known (default 20000)" },
  { env: "TOLLBOOTH_SHUTDOWN_GRACE_MS", where: ["cli"], help: "how long requests in flight get to finish on SIGTERM (default 10000)" },
  { env: "TOLLBOOTH_ALLOW_UNKNOWN", where: ["cli", "lib", "worker"], help: "true: a TOLLBOOTH_ name or flag this version does not read is a warning, not a refusal" },
  // The Worker's own bindings and settings.
  { env: "TOLLBOOTH_REPLAY", where: ["worker"] },
  { env: "TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY", where: ["worker"] },
  { env: "TOLLBOOTH_KV", where: ["worker"] },
  { env: "TOLLBOOTH_STATS_BUCKET", where: ["worker"] },
  // Read by your own code in REFERENCE.md's and the wiki's examples.
  { env: "TOLLBOOTH_STATS_URL", where: ["app"] },
  { env: "TOLLBOOTH_INGEST_TOKEN", where: ["app"] },
]);

export const KNOWN_ENV = Object.freeze(SETTINGS.map((s) => s.env));
const KNOWN_ENV_SET = new Set(KNOWN_ENV);

/** The options createTollbooth reads. */
export const NODE_OPTIONS = Object.freeze([
  "price", "payTo", "network", "asset", "pow", "paymentRequired", "powDifficulty", "powSecret", "replayStore",
  "botUserAgents", "preset", "chargeAgents", "chargeKnownFree", "freeAgents", "freePaths", "mode", "healthPaths", "charge", "free",
  "verifyX402", "x402", "mpp", "mppSecret", "mppNetworks", "tempo", "resourceBaseUrl",
  "adaptive", "adaptivePerBit", "maxDifficulty", "observe", "statsSink", "statsFile", "agentTopN", "paymentLog", "onPaymentAlert", "alertWebhook", "message",
  "verifyTimeoutMs", "settleTimeoutMs", "allowUnknown",
]);
/** The options createEdgeTollbooth reads. */
export const EDGE_OPTIONS = Object.freeze([
  "price", "payTo", "network", "asset", "pow", "paymentRequired", "powDifficulty", "secret", "store",
  "verifyX402", "mpp", "mppAssetAddress", "mppAssetName", "mppRealm",
  "botUserAgents", "preset", "chargeAgents", "chargeKnownFree", "freeAgents", "freePaths", "mode", "healthPaths", "charge", "free",
  "resourceBaseUrl", "observe", "statsSink", "agentTopN", "message", "notices", "onPaymentAlert", "verifyTimeoutMs", "allowUnknown",
]);

/** Edit distance between two short names (case aside), capped at `max + 1`. */
export function editDistance(a, b, max = 8) {
  a = String(a).toLowerCase(); b = String(b).toLowerCase();
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** An argument a command does not know, as an error may show it. Keys get typed
 *  in the wrong place, so an option is named only when it is letters and
 *  hyphens, up to 40 characters, and its value and any other word never are. */
export function shownArgument(arg) {
  const name = String(arg).split("=", 1)[0];
  return name.length <= 40 && /^--?[A-Za-z][A-Za-z-]*$/.test(name) ? name : "(not shown)";
}
/** What is wrong with an argument a command does not know. `known` is its own
 *  flags: "--payto=0x..." names a flag it has, written another way. */
export function argumentProblem(arg, known, words = []) {
  const s = String(arg), name = s.split("=", 1)[0];
  if (name !== s && known.includes(name)) return `${name} is written without "=" (a value goes after a space)`;
  const dash = s.startsWith("-");
  const near = dash ? nearestName(name, known) : s.length >= 3 && nearestName(s, words);
  return `${dash ? "unknown flag" : "unexpected argument"}: ${shownArgument(s)}${near ? ` (did you mean ${near}?)` : ""}`;
}

/** The known name nearest to `name`, when one is near enough to be what was
 *  meant: at most `within` edits away (default a third of the name's length,
 *  at least 2), or one name is the start of the other. Else null. */
export function nearestName(name, known, { within } = {}) {
  const n = String(name);
  const limit = within ?? Math.max(2, Math.floor(n.length / 3));
  let best = null, bestD = Infinity;
  for (const k of known) {
    let d = editDistance(n, k, limit);
    const a = n.toLowerCase(), b = String(k).toLowerCase();
    if (d > limit && a.length >= 4 && (b.startsWith(a) || a.startsWith(b))) d = limit;
    if (d < bestD) { bestD = d; best = k; }
  }
  return bestD <= limit ? best : null;
}

/** Whether a name is close enough to a known one to read as a typing slip
 *  (two edits or fewer): "TOLLBOOTH_OBSERV" for TOLLBOOTH_OBSERVE. */
export const isNearMiss = (name, known) => known.some((k) => editDistance(name, k, 2) <= 2);

/** The keys of `options` that createTollbooth (or the edge gate) does not read. */
export function unknownOptions(options, known) {
  if (!options || typeof options !== "object") return [];
  const set = new Set(known);
  return Object.keys(options).filter((k) => !set.has(k));
}

/** Whether a name no setting has was meant for this gate: it starts like
 *  TOLLBOOTH_, or its first word is TOLLBOOTH misspelt (TOLLBOTH_OBSERVE), in
 *  any case. */
export function looksLikeOurs(name) {
  const n = String(name);
  if (/^toll_?b/i.test(n)) return true;
  const first = n.split("_")[0];
  return n.includes("_") && first.length >= 6 && editDistance(first, "TOLLBOOTH", 3) <= 3 && nearestName(n, KNOWN_ENV) !== null;
}

/** The names in `env` that were meant as a setting and that no setting has. A
 *  value that is undefined is not a setting (a cleared variable). */
export function unknownEnv(env) {
  const out = [];
  try {
    for (const k of Object.keys(env || {})) {
      if (looksLikeOurs(k) && !KNOWN_ENV_SET.has(k) && env[k] !== undefined) out.push(k);
    }
  } catch { /* an environment that cannot be listed has nothing to check */ }
  return out.sort();
}

/** "TOLLBOOTH_OBSERV (did you mean TOLLBOOTH_OBSERVE?)" for each name. */
export function describeUnknown(names, known) {
  return names.map((n) => { const near = nearestName(n, known); return near ? `${n} (did you mean ${near}?)` : n; }).join(", ");
}

export const allowUnknownEnv = (env) => ["true", "1", "yes", "on"].includes(String((env && env.TOLLBOOTH_ALLOW_UNKNOWN) || "").trim().toLowerCase());

/** The --help lines for the settings that have one. */
export function settingsHelp() {
  const rows = SETTINGS.filter((s) => s.help && s.where.includes("cli"));
  const width = Math.max(...rows.map((s) => s.env.length), "PORT".length) + 3;
  const lines = rows.map((s) => `  ${s.env.padEnd(width)}${s.help}`);
  lines.push(`  ${"PORT".padEnd(width)}the port to listen on (default 4021; 0 picks a free one)`);
  return lines.join("\n");
}

/**
 * Read an on/off setting. "true", "1", "yes" and "on" are on; "false", "0",
 * "no", "off", empty and unset are off (case aside). Anything else ("ture")
 * throws, naming the setting: a value the gate would otherwise read as off,
 * while its owner meant on.
 */
const ON_WORDS = new Set(["true", "1", "yes", "on"]);
const OFF_WORDS = new Set(["false", "0", "no", "off", ""]);
export function readBool(value, name) {
  if (value === undefined || value === null || typeof value === "boolean") return Boolean(value);
  const v = String(value).trim().toLowerCase();
  if (ON_WORDS.has(v)) return true;
  if (OFF_WORDS.has(v)) return false;
  throw new TypeError(`${name}: the value set is not true or false. Set it to true or false.`);
}

// ---- Values, checked before anything starts ----
//
// A value the gate cannot use is an error naming the setting and the right form, never a silent default: the CLI refuses the start,
// the library throws, and a Worker or a Next.js middleware (which cannot
// refuse to start without failing every visitor) charges nobody and logs it.

// The value itself is never repeated: a key, a recovery phrase or a password
// typed into the wrong setting must not reach a terminal or a log.
const bad = (name, form) => { throw new TypeError(`${name}: the value set is not ${form}`); };

/** An http or https address with a host, as text. */
export function readHttpUrl(value, name, example = "https://your-site.example") {
  const v = String(value).trim();
  let u = null;
  if (/^https?:\/\//i.test(v)) { try { u = new URL(v); } catch { u = null; } }
  if (!u || !u.hostname) bad(name, `an address the gate can use. Write it in full, with http:// or https://, for example ${example}.`);
  return v;
}
/** A price in dollars: "$0.001" or "0.001". */
export function readPrice(value, name) {
  const v = String(value).trim();
  if (!/^\$?(0|[1-9]\d*)(\.\d{1,6})?$/.test(v) || !(Number(v.replace("$", "")) > 0)) bad(name, "a price. Use dollars with at most 6 decimals, for example $0.001.");
  return v;
}
// Networks whose receive address is 0x and 40 hex digits; any eip155:<id> is one too.
const EVM_NETWORKS = new Set(["base", "base-sepolia", "polygon", "arbitrum", "optimism", "avalanche", "celo", "sei", "monad", "robinhood", "ink", "arc", "ethereum"]);
// Contracts people paste in place of their wallet, beside the dollar tokens the
// gate reads (payments.js). Money sent to one of them is lost.
const CONTRACTS = new Set([...TOKEN_CONTRACTS.keys(),
  "0x078d782b760474a361dda0af3839290b0ef57ad6", "0x29219dd400f2bf60e5a23d13be72b486d4038894", "0x3600000000000000000000000000000000000000",
  "0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582", "0x74b7f16337b8972027f6196a17a631ac6de26d22", "0x79a02482a880bce3f13e09da970dc34db4cd24d1",
  "0xb88339cb7199b77e23db6e890353e22632ba630f", "0x4ae46a509f6b1d9056937ba4500cb143933d2dc8", "0x779ded0c9e1022225f8e0630b35a9b54be713736",
  "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42", "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca", "0x4200000000000000000000000000000000000006",
  "0xdac17f958d2ee523a2206206994597c13d831ec7", "0x6b175474e89094c44da98b954eedeac495271d0f", "0xc2132d05d31c914a87c6611c10748aeb04b58e8f",
  "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58", "0x2791bca1f2de4661ed88a30c99a7a9449aa84174",
  "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8", "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e",
]);
const BURNED = new Set(["0x000000000000000000000000000000000000dead", "0xdead000000000000000000000000000000000000", "0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead", `0x${"f".repeat(40)}`]);
/** What an address is when it is no one's wallet, or "". */
export function notAWallet(address) {
  const a = String(address || "").trim().toLowerCase();
  if (/^0x0{40}$/.test(a)) return "the zero address";
  if (BURNED.has(a) || /^0x0{37}[0-9a-f]{3}$/.test(a)) return "a burn address nobody holds the key to";
  if (CONTRACTS.has(a) || /^0x20c0{21}/.test(a)) return `the contract of a token${TOKEN_CONTRACTS.has(a) ? ` (${TOKEN_CONTRACTS.get(a)})` : ""}, not a wallet`;
  return "";
}
/** A receive address. On an EVM network it is 0x and 40 hex digits. */
export function readPayTo(value, name, network = "base") {
  const v = String(value).trim();
  const net = String(network || "base").trim().toLowerCase();
  if ((EVM_NETWORKS.has(net) || net.startsWith("eip155:") || /^0x/i.test(v)) && !/^0x[0-9a-fA-F]{40}$/.test(v)) bad(name, "a wallet address. Use the public receive address: 0x and 40 hex digits.");
  if (/^0x[0-9a-fA-F]{40}$/.test(v)) {
    const what = notAWallet(v);
    if (what) bad(name, `a wallet: it is ${what}, and money sent there is lost. Use your own public receive address.`);
    // Written in mixed case, an address carries a checksum: a wrong digit shows.
    const hex = v.slice(2);
    if (hex !== hex.toLowerCase() && hex !== hex.toUpperCase() && checksumAddress(v) !== `0x${hex}`) bad(name, "a correct address: its capital letters do not match its digits, so a character is wrong. Copy it again from your wallet.");
  }
  return v;
}
/** A price above this many dollars per request gets a line in the log. */
export const HIGH_PRICE = 1;
/** What to say of a price that is unusually high, or "". */
export function priceNote(price) {
  const n = Number(String(price).trim().replace("$", ""));
  return n > HIGH_PRICE ? `the price is $${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })} for every single request. If that is not what you meant, set TOLLBOOTH_PRICE in dollars, for example $0.001.` : "";
}
/** Observe or charge. A TOLLBOOTH_OBSERVE that is set and empty says neither,
 *  so the gate watches: an unclear setting never charges anyone. */
export const OBSERVE_UNCLEAR = "TOLLBOOTH_OBSERVE is set but empty, so this gate only watches and charges nobody. Set it to false to charge, or to true to keep watching.";
export const observeUnclear = (env) => typeof env?.TOLLBOOTH_OBSERVE === "string" && env.TOLLBOOTH_OBSERVE.trim() === "";
/** Set to nothing: an empty value, or one of spaces only. */
export const isBlank = (v) => typeof v === "string" && v.trim() === "";
/** Observe or charge, from the option (else TOLLBOOTH_OBSERVE), read as the
 *  CLI reads it. Answers { observe, note }: a value that is no yes or no
 *  watches and never charges, and `note` says so. It does not throw, because
 *  a gate in someone's app must not take the site down over a typing slip. */
export function readObserve(option, env = {}) {
  const given = option !== undefined && option !== null;
  const v = given ? option : env?.TOLLBOOTH_OBSERVE;
  if (!given && observeUnclear(env)) return { observe: true, note: OBSERVE_UNCLEAR };
  const name = given ? "observe" : "TOLLBOOTH_OBSERVE";
  if (isBlank(v)) return { observe: true, note: `${name} is set but empty, so this gate only watches and charges nobody. Set it to false to charge, or to true to keep watching.` };
  try {
    if (v && typeof v === "object") throw new TypeError();
    return { observe: readBool(v, name), note: "" };
  } catch {
    return { observe: true, note: `${name}: the value set is not true or false, so this gate only watches and charges nobody. Set it to false to charge, or to true to keep watching.` };
  }
}
/** Options without the ones set to nothing, and their names. `observe` stays:
 *  there, nothing means watch. A blank resourceBaseUrl is the usual way to
 *  give none, so it is dropped without a word. */
export function withoutBlanks(options) {
  const config = {}, blank = [];
  for (const [k, v] of Object.entries(options || {})) {
    if (k === "observe" || !isBlank(v)) config[k] = v;
    else if (k !== "resourceBaseUrl") blank.push(k);
  }
  return { config, blank };
}
/** The health paths from an array or a comma list; "off" is none, and nothing
 *  at all is the default. */
export function readHealthPaths(value, fallback) {
  if (Array.isArray(value)) return value.map(String);
  const v = String(value ?? "").trim();
  if (v.toLowerCase() === "off") return [];
  const list = v.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : [...fallback];
}
/** What the gate does when one of these is set to nothing. Each is read as if
 *  it were not set at all. */
const BLANK_MEANS = {
  TOLLBOOTH_PAYTO: "no wallet, so no money is taken",
  TOLLBOOTH_FACILITATOR_URL: "no payment service, so no money is taken",
  TOLLBOOTH_SECRET: "a random secret, new at each start",
  TOLLBOOTH_ADMIN_TOKEN: "no token, so the dashboard is open to anyone (counts only)",
  TOLLBOOTH_PAYMENT_REQUIRED: "false: a crawler can solve a proof-of-work in place of paying",
  TOLLBOOTH_STATS_FILE: "no file, so the counts are lost at a restart",
  TOLLBOOTH_REPLAY_SQLITE: "no shared file, so each process keeps its own record of solved tokens",
  TOLLBOOTH_FREE_PATHS: "the default list; off means none",
  TOLLBOOTH_HEALTH_PATHS: "the default list; off means none",
  TOLLBOOTH_FREE_AGENTS: "nobody is added to the free list",
  TOLLBOOTH_CHARGE_AGENTS: "nobody is added to the charged list",
  TOLLBOOTH_PRICE: "$0.001",
  TOLLBOOTH_NETWORK: "base",
};
/** One sentence naming the settings that are set to nothing, or "". Those with
 *  a line or a refusal of their own are left out. */
export function blankNote(env, where) {
  const own = new Set(["TOLLBOOTH_OBSERVE", "TOLLBOOTH_UPSTREAM", "TOLLBOOTH_CONFIG"]);
  const names = SETTINGS.filter((s) => s.where.includes(where) && !own.has(s.env) && isBlank(env?.[s.env])).map((s) => s.env);
  if (!names.length) return "";
  return `set but empty, so read as not set: ${names.map((n) => (BLANK_MEANS[n] ? `${n} (${BLANK_MEANS[n]})` : n)).join(", ")}.`;
}
/** A whole number from `min` to `max`. */
export function readWhole(value, name, { min, max, what = "" }) {
  const n = typeof value === "number" ? value : /^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) bad(name, `a whole number from ${min} to ${max}${what}.`);
  return n;
}
export const MODES = Object.freeze(["bots", "strict", "all"]);
export function readMode(value, name) {
  const v = String(value);
  if (!MODES.includes(v)) bad(name, `a mode. Use bots, strict or all.${v.trim().toLowerCase() === "observe" ? " To watch without charging, set observe (TOLLBOOTH_OBSERVE=true)." : ""}`);
  return v;
}
/** The longest time limit a setting takes (10 minutes). */
export const TIME_LIMIT_MAX_MS = 600_000;
const timeLimit = { min: 1, max: TIME_LIMIT_MAX_MS, what: " (milliseconds)" };
export const readTimeLimit = (value, name) => readWhole(value, name, timeLimit);
const wholeUpTo = (min, what) => (value, name) => readWhole(value, name, { min, max: Number.MAX_SAFE_INTEGER, what });
export const readAgentTopN = wholeUpTo(0, " (how many unmatched user-agents the stats show; 100 is the most, 0 shows none)");
export const readPerBit = wholeUpTo(1, " (charged requests a minute for one more bit; 300 is the default)");
export function readReplayStore(value, name) {
  if (String(value).trim().toLowerCase() !== "memory") bad(name, "a store. The one word it takes is memory (one process serves this secret). For several processes set TOLLBOOTH_REPLAY_SQLITE to a file they share, or pass replayStore in code.");
  return "memory";
}
export function readChainIds(value, name) {
  const v = String(value).trim().toLowerCase();
  if (v === "all") return "all";
  const ids = v.split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length || !ids.every((s) => /^\d{1,15}$/.test(s))) bad(name, "a list of chain ids. Use numbers, for example 8453,42220, or all.");
  return ids.map(Number);
}
export const readPaymentLog = (value, name) => readWhole(value, name, { min: 0, max: 5000, what: " (payments kept; 0 keeps none)" });
export const readPowBits = (value, name) => readWhole(value, name, { min: 1, max: 32, what: " (18 is the default; each step up doubles the work)" });

/** Whether a value reads as a key or a recovery phrase, whatever it was set
 *  as: a secret's usual prefix, 11 or more words of a phrase, or one long run
 *  of a key's letters and digits (base64 writes a slash now and then, so a few
 *  are allowed). So does an address (https://...), which can carry one. Such a
 *  value is never printed. An absolute path is none. */
export function readsAsKey(value) {
  const v = String(value ?? "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return true;
  if (/^([A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{86}==)$/.test(v)) return true; // 32 or 64 bytes in base64, whatever its slashes
  const words = v.split(/[\s,]+/);
  if (words.length >= 11 && words.every((w) => /^[A-Za-z]{3,8}$/.test(w))) return true;
  if (/^(sk|pk|rk|whsec|ghp|a402)_[^\s/]{12,}$/.test(v)) return true;
  if (!/^[A-Za-z0-9+=_-][A-Za-z0-9+/=_-]{31,}$/.test(v)) return false;
  if (/^(0x)?[0-9a-f]+$/i.test(v) || (/\d/.test(v) && /^([A-Z0-9]+|[a-z0-9]+)$/.test(v))) return true;
  return /[A-Z]/.test(v) && /[a-z]/.test(v) && /\d/.test(v) && v.split("/").length - 1 <= v.length / 16;
}
/** A file the gate keeps something in. A value that reads as a key is refused,
 *  so no file is made under it. */
export function readFilePath(value, name) {
  if (readsAsKey(value)) bad(name, "a file path: it reads as a key or an address. Use a full path, for example /var/lib/tollbooth/stats.json.");
  return String(value);
}

/** The addresses of the operator's own proxies: a comma list of IP addresses,
 *  ranges (10.0.0.0/8) and the names loopback, linklocal and uniquelocal. */
export function readTrustProxy(value, name) {
  const list = String(value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const [i, a] of list.entries()) {
    const m = /^([0-9a-f.:]+)(?:\/(\d{1,3}))?$/.exec(a);
    const v4 = m && /^(\d{1,3})(\.\d{1,3}){3}$/.test(m[1]) && m[1].split(".").every((n) => Number(n) < 256);
    let v6 = false;
    if (m && !v4 && m[1].includes(":")) { try { v6 = Boolean(new URL(`http://[${m[1]}]/`)); } catch { v6 = false; } }
    if (["loopback", "linklocal", "uniquelocal"].includes(a) || ((v4 || v6) && Number(m[2] ?? 1) <= (v4 ? 32 : 128) && Number(m[2] ?? 1) > 0)) continue;
    throw new TypeError(`${name}: entry ${i + 1} is not an address of a proxy. Use IP addresses or ranges, for example loopback,10.0.0.0/8. Only name proxies you run: what they say of a visitor's address is believed.`);
  }
  return list;
}
export function readUpstreamHost(value, name) {
  const v = String(value).trim().toLowerCase();
  if (!["auto", "public", "upstream"].includes(v)) bad(name, "a choice. Use auto, public or upstream.");
  return v;
}

/** The path of a web page of the owner's own (the file is read at start). */
export function readErrorPagePath(value, name) {
  const v = String(value).trim();
  if (/^https?:/i.test(v) || !/\.html?$/i.test(v)) bad(name, "a page. Use the path of an .html file on this machine, for example /etc/tollbooth/sorry.html.");
  return v;
}

/** Check every value the CLI reads and can judge by itself. Answers the list
 *  of problems, one sentence each, empty when all is well. */
export function valueProblems(env) {
  const out = [];
  const set = (name) => { const v = env[name]; return v !== undefined && v !== null && String(v).trim() !== ""; };
  if (isBlank(env.TOLLBOOTH_UPSTREAM)) out.push("TOLLBOOTH_UPSTREAM is set but empty, so there is no site to show and every visitor would get a line of JSON in its place. Set it to your site's address, for example http://localhost:3000. To run a gate with no site behind it, remove the setting.");
  const check = (name, read) => { if (set(name)) { try { read(env[name], name); } catch (e) { out.push(e.message); } } };
  check("TOLLBOOTH_UPSTREAM", (v, n) => readHttpUrl(v, n, "http://localhost:3000"));
  check("TOLLBOOTH_RESOURCE_BASE", readHttpUrl);
  check("TOLLBOOTH_FACILITATOR_URL", (v, n) => readHttpUrl(v, n, "https://x402.org/facilitator"));
  check("TOLLBOOTH_PRICE", readPrice);
  check("TOLLBOOTH_PAYTO", (v, n) => readPayTo(v, n, env.TOLLBOOTH_NETWORK));
  const settles = ["TOLLBOOTH_FACILITATOR_URL", "TOLLBOOTH_CDP_API_KEY_ID"].find(set);
  if (settles && !set("TOLLBOOTH_PAYTO")) out.push(`TOLLBOOTH_PAYTO is ${env.TOLLBOOTH_PAYTO === undefined ? "not set" : "empty"}, but ${settles} is set to settle payments: there is no wallet to pay. Set TOLLBOOTH_PAYTO to your public receive address, or remove ${settles} to run on proof-of-work.`);
  if (set("TOLLBOOTH_CDP_API_KEY_ID") !== set("TOLLBOOTH_CDP_API_KEY_SECRET")) out.push("TOLLBOOTH_CDP_API_KEY_ID and TOLLBOOTH_CDP_API_KEY_SECRET go together, and only one of them is set. Set both, or neither.");
  check("TOLLBOOTH_POW_BITS", readPowBits);
  check("TOLLBOOTH_MODE", readMode);
  check("TOLLBOOTH_VERIFY_TIMEOUT_MS", readTimeLimit);
  check("TOLLBOOTH_SETTLE_TIMEOUT_MS", readTimeLimit);
  check("TOLLBOOTH_PAYMENT_LOG", readPaymentLog);
  check("TOLLBOOTH_STATS_FILE", readFilePath);
  check("TOLLBOOTH_REPLAY_SQLITE", readFilePath);
  check("TOLLBOOTH_ALERT_WEBHOOK", (v, name) => readHttpUrl(v, name, "https://hooks.example/..."));
  check("TOLLBOOTH_MPP", readBool);
  check("TOLLBOOTH_MPP_NETWORKS", readChainIds);
  check("TOLLBOOTH_ALLOW_UNKNOWN", readBool);
  check("TOLLBOOTH_CHARGE_KNOWN_FREE", readBool);
  check("TOLLBOOTH_TEMPO_RECIPIENT", readPayTo);
  check("TOLLBOOTH_REPLAY_STORE", readReplayStore);
  check("TOLLBOOTH_AGENT_TOP_N", readAgentTopN);
  check("TOLLBOOTH_ADAPTIVE_PER_BIT", readPerBit);
  check("TOLLBOOTH_ERROR_PAGE", readErrorPagePath);
  check("TOLLBOOTH_SHUTDOWN_GRACE_MS", (v, n) => readWhole(v, n, { min: 0, max: Number.MAX_SAFE_INTEGER, what: " (milliseconds; 120000 is the most the gate waits)" }));
  check("TOLLBOOTH_TRUST_PROXY", readTrustProxy);
  check("TOLLBOOTH_UPSTREAM_HOST", readUpstreamHost);
  check("TOLLBOOTH_MAX_BODY_BYTES", (v, n) => readWhole(v, n, { min: 1, max: Number.MAX_SAFE_INTEGER, what: " (bytes; leave it unset for no limit)" }));
  check("PORT", (v, n) => readWhole(v, n, { min: 0, max: 65535, what: " (0 picks a free port)" }));
  return out;
}
