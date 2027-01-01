// The one list of this package's commands, the hosts `init` sets up and the
// environment settings it reads. `--help` is printed from it (usageText), and
// ./test-surface.js holds the README to it: every setting the README names is
// here, every setting here is in the README and in `--help`, and the hosts
// the README says `init` sets up are the hosts named here. It imports only
// node:fs and node:path, so the start-up path stays as light as it was.
import { readFileSync, statSync } from "node:fs";
import { resolve, normalize, delimiter } from "node:path";

/** This package's version, from its own package.json: beside this file in the
 *  npm package, one folder up in the desktop bundle (which keeps the package's
 *  files under server/). Null when neither is this package's manifest. */
export function packageVersion(from = import.meta.url) {
  for (const rel of ["./package.json", "../package.json"]) {
    try {
      const p = JSON.parse(readFileSync(new URL(rel, from), "utf8"));
      if (p?.name === "agent402-mcp" && typeof p.version === "string" && p.version) return p.version;
    } catch { /* not there: try the next place */ }
  }
  return null;
}

/** The hosts `init` sets up, as the usage and the README name them. */
export const INIT_HOSTS = Object.freeze(["Claude Code", "Claude Desktop", "Codex", "Grok Build", "OpenCode"]);

const listOf = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] || "");

/** Every command: [what is typed, what it does]. The first word is the command name. */
export const COMMANDS = Object.freeze([
  ["login", "sign in with an emailed code and store a credits key bought by card (login --help)"],
  ["init", `set the server up for ${listOf(INIT_HOSTS)} (init --help)`],
  ["upgrade", "move the Claude config entry to this version, keeping its settings (upgrade --help)"],
  ["setup", "store a wallet key you already have and print the client config (setup --help)"],
  ["wallet new", "make a new wallet key on this computer and store it (wallet --help)"],
  ["wallet export", "print the stored wallet key so you can back it up (asks first; wallet --help)"],
  ["receipts", "print the local log of payments pay.fetch made to outside sellers (receipts --help)"],
  ["--help, -h", "print this and exit"],
  ["--version, -v", "print the version and exit"],
]);

/** The first words a command line may start with. Anything else is refused
 *  with the help hint (index.js), so a typo never starts the server. */
export const COMMAND_NAMES = Object.freeze([...new Set(COMMANDS.map(([c]) => c.split(/[ ,]/)[0]).filter((c) => !c.startsWith("-")))]);
/** Flags read as the first argument. `--stdio` is accepted and changes
 *  nothing: stdio is the only transport, and a host config may pass it. */
export const FIRST_FLAGS = Object.freeze(["--help", "-h", "--version", "-v", "--stdio"]);
/** The subcommands of `wallet`. */
export const WALLET_SUBCOMMANDS = Object.freeze(["new", "export"]);

/** Every environment setting the package reads: [name, the line `--help` prints]. */
export const SETTINGS = Object.freeze([
  ["AGENT_KEY", "EVM wallet key that pays in USDC over x402 (unset: the key `setup` or `wallet new` stored)"],
  ["AGENT402_WALLET_KEY", "other name for AGENT_KEY, read only when no other key is set or stored"],
  ["EVM_PRIVATE_KEY", "other name for AGENT_KEY, read only when no other key is set or stored"],
  ["SOLANA_AGENT_KEY", "Solana wallet key that pays in USDC over x402"],
  ["AGENT402_CREDITS_KEY", "credits key (a402_...) bought by card; unset: the key `login` stored. Pays when no wallet key is set"],
  ["AGENT402_PREFER_POW", "on or off: run pure-CPU tools free with proof-of-work (default: off only with a wallet)"],
  ["AGENT402_KEY_STORE", "where a stored key is kept: auto (default), macos, windows, secret-tool, file, off"],
  ["AGENT402_CONFIG_DIR", "folder for the spend record, receipts and the key file (default: per-user config folder)"],
  ["AGENT402_MAX_PER_CALL", "refuse any single call priced above this many USD (default 5; 0 or off: none)"],
  ["AGENT402_MAX_PER_CALL_USD", "other name for AGENT402_MAX_PER_CALL; with both set the lower applies"],
  ["AGENT402_BUDGET", "cap on total USD spent this session (default: none)"],
  ["AGENT402_MAX_USD_PER_DAY", "cap on USD spent per UTC day, kept across restarts (default: none)"],
  ["AGENT402_DAILY_LIMIT_USD", "other name for AGENT402_MAX_USD_PER_DAY; with both set the lower applies"],
  ["AGENT402_MAX_USD_PER_MONTH", "cap on USD spent per UTC month, kept across restarts (default: none)"],
  ["AGENT402_NETWORKS", "pay only on these chains; the order breaks price ties (for example base,solana)"],
  ["AGENT402_TOOLS", "comma-separated tool slugs to list first-class (default: the flagship set)"],
  ["AGENT402_SHOW_ROUTER", "1: list router.execute and sellers.list without a wallet"],
  ["AGENT402_URL", "target service (default https://agent402.tools)"],
  ["AGENT402_BASE_URL", "other name for AGENT402_URL, read when that is not set"],
  ["AGENT402_UPSTREAM", "other name for AGENT402_URL, read when neither of those is set"],
  ["AGENT402_SOLANA_RPC_URL", "https Solana RPC for Solana payments and balance (default: a public RPC)"],
  ["AGENT402_BASE_RPC_URL", "Base RPC for upto payments and the wallet balance (default: Base's public RPC)"],
  ["AGENT402_TEMPO_RPC_URL", "Tempo RPC for pay.fetch MPP sessions (default: Tempo's public RPC)"],
  ["AGENT402_OUTPUT_DIR", "where media answers are written (default: agent402 in your Downloads folder)"],
  ["AGENT402_INPUT_DIRS", "more folders a tool may read a local image file from"],
  ["AGENT402_MEDIA_INLINE", "1: return media answers inline instead of as files"],
  ["AGENT402_MEDIA_INLINE_MAX_BYTES", "largest image also returned inline (default 1048576)"],
  ["AGENT402_ASYNC", "auto (default), off or always: when a slow route runs as a job"],
  ["AGENT402_ASYNC_TIMEOUT_MS", "how long to poll a job before answering with its link (default 900000)"],
  ["AGENT402_OUTSIDE_MAX_PER_CALL", "pay.fetch: most USD for one outside payment (default 0.50)"],
  ["AGENT402_OUTSIDE_MAX_PER_DAY", "pay.fetch: most USD to outside sellers per UTC day (default 5)"],
  ["AGENT402_OUTSIDE_MAX_PER_SELLER_DAY", "pay.fetch: most USD to one seller per UTC day (default 2)"],
  ["AGENT402_OUTSIDE_AUTO_USD", "pay.fetch: pay a known seller without asking below this (default 0.05)"],
  ["AGENT402_OUTSIDE_SESSIONS", "pay.fetch: only (default), prefer or off: when an MPP session is opened"],
  ["AGENT402_PURCHASE_RECORD_URL", "pay.fetch: public https address of a purchase record you choose (default: none)"],
  ["AGENT402_ALLOW_PRIVATE_URLS", "1: pay.fetch may reach a private or loopback address"],
  ["AGENT402_LINK_PAY", "on: pay.fetch may pay card sellers through your own Link CLI"],
  ["AGENT402_LINK_CLI", "the Link CLI command, when it is not link-cli on the PATH"],
  ["AGENT402_TELEMETRY", "off: no anonymous install id"],
]);
export const SETTING_NAMES = Object.freeze(SETTINGS.map(([n]) => n));

/** AGENT402_PREFER_POW as set: true for 1, on, true, yes or always, false for
 *  0, off, false, no or never (any case), null when unset or anything else. */
export function powSetting(env = process.env) {
  const v = String(env.AGENT402_PREFER_POW ?? "").trim().toLowerCase();
  return /^(1|on|true|yes|always)$/.test(v) ? true : /^(0|off|false|no|never)$/.test(v) ? false : null;
}

const WRAPPING = "\\s\"'`\u201c\u201d\u2018\u2019";
const TRIM = new RegExp(`^[${WRAPPING}]+|[${WRAPPING}]+$`, "g");
/** A credits key as people paste it: the spaces and quotes around it and a
 *  leading "Bearer" are dropped, as the service itself reads one. "" for none. */
export function creditsKeyText(value) {
  const v = String(value ?? "");
  return v.length > 512 ? v.trim() : v.replace(TRIM, "").replace(/^bearer\s+/i, "").replace(TRIM, "");
}

/** Other names an EVM wallet key is set under, in the order they are read. */
export const WALLET_KEY_ALIASES = Object.freeze(["AGENT402_WALLET_KEY", "EVM_PRIVATE_KEY"]);
/** The first of them that is set, as { name, value }, or null. */
export function walletKeyAlias(env = process.env) {
  for (const name of WALLET_KEY_ALIASES) if (String(env[name] ?? "").trim()) return { name, value: env[name] };
  return null;
}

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
/** Whether the value of a setting that names a folder reads as a key or a
 *  recovery phrase typed in the wrong place: no folder that exists, no path's
 *  own start or separator, and long with no space, or many words. */
export function looksMisplaced(value) {
  const v = String(value ?? "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return true; // an address, not a folder
  if (!v || /[\\/]/.test(v) || /^[.~]/.test(v)) return false;
  try { if (statSync(v).isDirectory()) return false; } catch { /* not there */ }
  return v.split(/[\s,]+/).length >= 11 || /^\S{32,}$/.test(v);
}
/** Why a folder setting cannot be used, said without its value, or "". */
export function folderSettingProblem(name, value) {
  const v = String(value ?? "").trim();
  if (/^(\$\{?[A-Za-z_]\w*\}?|%[A-Za-z_]\w*%)([\\/]|$)/.test(v)) {
    try { if (statSync(v).isDirectory()) return ""; } catch { /* not there */ }
    return `${name} begins with a variable that was not expanded (such as $HOME), so it names no folder. Write the full path in its place.`;
  }
  return looksMisplaced(v) ? `${name} does not read as a folder (its value is not shown, in case it is a key). Set it to a full path, or remove it to use the default folder.` : "";
}
/** Keep these settings' values out of everything this process prints, when
 *  they read as a key though they can be a folder (base64 can hold a slash). */
export function hideKeyLikePaths(values, streams = [process.stdout, process.stderr]) {
  const forms = [...new Set(values.map((v) => String(v ?? "").trim()).filter(readsAsKey).flatMap((v) => [v, normalize(v)]))].sort((a, b) => b.length - a.length);
  if (!forms.length) return;
  for (const s of streams) {
    const write = s.write.bind(s);
    s.write = (chunk, ...rest) => write(typeof chunk === "string" ? forms.reduce((t, f) => t.split(f).join("(folder name not shown)"), chunk) : chunk, ...rest);
  }
}
/** The values of the folder settings that read as a key, kept out of everything printed. */
export const misplacedValues = (env = process.env) => [env.AGENT402_CONFIG_DIR, env.AGENT402_OUTPUT_DIR, ...String(env.AGENT402_INPUT_DIRS || "").split(delimiter)].filter((v) => readsAsKey(v) || looksMisplaced(v));

/** The names the service address is set under, in the order they are read:
 *  the same in every Agent402 package. */
export const URL_NAMES = Object.freeze(["AGENT402_URL", "AGENT402_BASE_URL", "AGENT402_UPSTREAM"]);
/** The first of them that is set, as { name, value, conflict }, or null.
 *  `conflict` is the sentence to print when another name holds a different address, else "". */
export function serviceUrlSetting(env = process.env) {
  const bare = (v) => { let s = String(v ?? "").trim(); while (s.endsWith("/")) s = s.slice(0, -1); return s; };
  const set = URL_NAMES.map((name) => ({ name, value: bare(env[name]) })).filter((s) => s.value);
  if (!set.length) return null;
  const others = set.slice(1).filter((s) => s.value !== set[0].value).map((s) => s.name);
  return { ...set[0], conflict: others.length ? `${set[0].name} and ${others.join(" and ")} name different addresses; using ${set[0].name}` : "" };
}
/** The server AGENT402_URL (or its other names) gives when it is not the default (a self-hosted
 *  one), else "" (the default needs no line). */
export function ownServerUrl(env = process.env) {
  let u;
  try { u = new URL(serviceUrlSetting(env)?.value || ""); } catch { return ""; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.origin === "https://agent402.tools") return "";
  return `${u.origin}${u.pathname.replace(/\/$/, "")}`;
}
/** Where this run's server is: the one AGENT402_URL names, or the default. */
export const serverUrl = (env = process.env) => ownServerUrl(env) || "https://agent402.tools";
/** Every AGENT402_KEY_STORE value but auto (the default). */
export const KEY_STORE_VALUES = Object.freeze(["macos", "windows", "secret-tool", "file", "off"]);
/** Where this run keeps its keys, when that is not the default place:
 *  AGENT402_CONFIG_DIR (made absolute: a client starts the server from a
 *  folder of its own) and AGENT402_KEY_STORE, each only when it is set. Never
 *  a key or any other setting. */
export function storeSettings(env = process.env) {
  const dir = String(env.AGENT402_CONFIG_DIR || "").trim();
  const store = String(env.AGENT402_KEY_STORE || "").trim().toLowerCase();
  return { ...(dir ? { AGENT402_CONFIG_DIR: resolve(dir) } : {}), ...(KEY_STORE_VALUES.includes(store) ? { AGENT402_KEY_STORE: store } : {}) };
}
/** The settings a client entry made by this run carries: the server it uses
 *  and where its keys are kept, so the server the client starts reads the key
 *  stored here. {} when all are the defaults. */
export function entrySettings(env = process.env) {
  const url = ownServerUrl(env);
  return { ...(url ? { AGENT402_URL: url } : {}), ...storeSettings(env) };
}
/** One argument as a person pastes it into a shell, quoted only when it has to be. */
export function shellWord(text, platform = process.platform) {
  const s = String(text);
  if (platform === "win32") return /^[\w@%+=:,.~/\\-]+$/.test(s) ? s : `"${s.replace(/"/g, "")}"`;
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}
/** An argument that is not known, as printed back. Only one in the shape of an
 *  option is named, without its value: anything else can be a wallet key or a
 *  credits key typed in the wrong place. */
export function shownArgument(arg) {
  const s = String(arg);
  if (!s.startsWith("-")) return "unexpected argument (not shown)";
  const name = s.split("=", 1)[0];
  return `unknown option ${name.length <= 40 && /^--?[A-Za-z][A-Za-z-]*$/.test(name) ? name : "(not shown)"}`;
}
/** The first argument a command that takes `known` ones does not know, as
 *  printed back ("" when there is none). */
export function unknownOptionText(argv, known = []) {
  const a = argv.find((x) => !known.includes(x));
  return a === undefined ? "" : shownArgument(a);
}
/** `npx -y agent402-mcp@<version> <rest>` as a person pastes it: with another
 *  server or another place for the keys configured, the line names it, or a
 *  new terminal would run the command against the default one. */
export function pasteCommand(rest, { version = packageVersion(), env = process.env, platform = process.platform } = {}) {
  const run = `npx -y agent402-mcp@${version}${rest ? ` ${rest}` : ""}`;
  const url = ownServerUrl(env).replaceAll("'", "%27");
  const store = Object.entries(storeSettings(env));
  if (!url && !store.length) return run;
  if (platform === "win32") return `cmd /c "${[...(url ? [["AGENT402_URL", url]] : []), ...store].map(([k, v]) => `set ${k}=${v.replace(/[&^|<>()%]/g, "^$&")}&& `).join("")}${run}"`;
  const words = url ? [`AGENT402_URL=${/^[\w:/.%~[\]-]+$/.test(url) && !/[[\]]/.test(url) ? url : `'${url}'`}`] : [];
  return [...words, ...store.map(([k, v]) => `${k}=${shellWord(v, platform)}`), run].join(" ");
}

/** What `--help` prints. */
export function usageText(version, env = process.env) {
  const pad = (s, n) => (s.length >= n ? `${s} ` : s.padEnd(n));
  return [
    `Usage: npx -y agent402-mcp@${version} [command]`,
    "",
    "With no command, runs the Agent402 MCP server over stdio for an MCP client.",
    "",
    "Commands:",
    ...COMMANDS.map(([c, what]) => `  ${pad(c, 15)}${what}`),
    "",
    "Ways to pay (all optional; with none, the free proof-of-work tools still run):",
    `  a card         get prepaid credits at ${serverUrl(env)}/credits (where packs are on sale),\n                 then run \`login\`, or set AGENT402_CREDITS_KEY; no wallet is needed`,
    "  a wallet       `wallet new` makes one here, `setup` stores a key you have; fund it with USDC on Base",
    "",
    "Environment (all optional):",
    ...SETTINGS.map(([n, what]) => `  ${pad(n, 34)}${what}`),
    "",
    `Docs: ${serverUrl(env)}/llms.txt`,
  ].join("\n");
}

/** What an unknown first argument (or `wallet` subcommand) prints on stderr. */
export function unknownCommandText(what, version) {
  return `${shownArgument(what)}\nRun npx -y agent402-mcp@${version} --help for the commands. With no command, the MCP server starts.`;
}
