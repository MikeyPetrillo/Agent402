// OpenClaw plugin entry (listed in package.json "openclaw.extensions").
// register() is what OpenClaw's loader calls - several times per gateway start
// (discovery, activation, per session), so registration is idempotent and the
// proxy is started once as a plugin service.
import { mkdirSync, openSync, writeSync, fchmodSync, closeSync, statSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { buildProvider, setActiveProxy, setCachedRoutes, DEFAULT_PORT, PLUGIN_ID } from "./provider.js";
import { startProxy, loadRoutes, resolveUpstream, envKeysGoTo, cleanCreditsKey, isCreditsKeyForm, keySpaceNote } from "./proxy.js";
export { cleanCreditsKey, isCreditsKeyForm };
import { readOwnFile } from "./staged-write.js";
import { acceptUsd, acceptAmount, guardSignedAmount, acceptValidityTooLong, MAX_VALIDITY_SECONDS } from "./known-assets.js";
export { acceptUsd, acceptAmount, signedPaymentProblem, signedValidityProblem, KNOWN_ASSETS, MAX_VALIDITY_SECONDS } from "./known-assets.js";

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
/** What is wrong with the two folder settings, or "". */
export const homeProblem = (env = process.env) => ["AGENT402_HOME", "AGENT402_OPENCLAW_HOME"].map((n) => folderSettingProblem(n, env[n])).find(Boolean) || "";

export const STATE_DIR = () => join(process.env.AGENT402_OPENCLAW_HOME || join(homedir(), ".openclaw"), "agent402");
export const CREDITS_KEY_FILE = () => join(STATE_DIR(), "credits.key");
export const WALLET_KEY_FILE = () => join(STATE_DIR(), "wallet.key");

/** The harness-neutral config directory the `start` command keeps its wallet
 *  and spend record in: AGENT402_HOME when set, else %APPDATA%\agent402 on
 *  Windows, else $XDG_CONFIG_HOME/agent402, else ~/.config/agent402. */
export function CONFIG_DIR(env = process.env, platform = process.platform) {
  const own = String(env.AGENT402_HOME || "").trim();
  if (own) return own;
  if (platform === "win32" && String(env.APPDATA || "").trim()) return join(env.APPDATA.trim(), "agent402");
  const xdg = String(env.XDG_CONFIG_HOME || "").trim();
  return join(xdg || join(homedir(), ".config"), "agent402");
}
export const CONFIG_WALLET_KEY_FILE = () => join(CONFIG_DIR(), "wallet.key");
// The provider's own record: never the file another agent402 package keeps.
export const SPEND_FILE = () => join(CONFIG_DIR(), "model-provider-spend.json");

const WALLET_KEY_SHAPE = /^0x[0-9a-fA-F]{64}$/;

/** Generate a fresh EVM spending key into `file` (directory 0700, file 0600,
 *  never overwriting an existing file). Needs viem (installed with this package).
 *  Returns { address, file, created }: created is false when the file already
 *  held a key (its address is read back). Null when viem is not installed or
 *  the file holds no key. */
export async function createWalletFile(file) {
  let accounts;
  try { accounts = await import("viem/accounts"); } catch { return null; }
  const { generatePrivateKey, privateKeyToAccount } = accounts;
  const pk = generatePrivateKey();
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  let fd;
  try {
    // Created only when missing (never an existing file, never through a link).
    fd = openSync(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600);
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    const held = readOwnFile(file).trim();
    return WALLET_KEY_SHAPE.test(held) ? { address: privateKeyToAccount(held).address, file, created: false } : null;
  }
  try {
    try { fchmodSync(fd, 0o600); } catch { /* best effort (a filesystem without modes) */ }
    const buf = Buffer.from(pk + "\n", "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally { closeSync(fd); }
  return { address: privateKeyToAccount(pk).address, file, created: true };
}

/** Wallet key precedence: plugin config > env > ~/.openclaw/agent402/wallet.key
 *  (the wallet `setup` generates when no payment method exists yet) > the
 *  config directory's wallet.key (the wallet `start` generates) > the names
 *  other Agent402 packages read, AGENT_KEY then EVM_PRIVATE_KEY, and those only
 *  while no credits key is set. Only a well-formed 0x + 64 hex key counts;
 *  anything else is "no wallet". While pluginConfig.upstream is an address
 *  envKeysGoTo refuses, only pluginConfig.walletKey counts. */
export function resolveWalletKey(pluginConfig = {}) {
  const cands = [
    typeof pluginConfig.walletKey === "string" ? pluginConfig.walletKey.trim() : "",
  ];
  if (!envKeysGoTo(pluginConfig.upstream)) return cands.find((k) => WALLET_KEY_SHAPE.test(k)) || null;
  cands.push((process.env.AGENT402_WALLET_KEY || "").trim());
  for (const f of [WALLET_KEY_FILE(), CONFIG_WALLET_KEY_FILE()]) {
    // Read only a plain file this user owns (./staged-write.js readOwnFile).
    try { cands.push(readOwnFile(f).trim()); } catch { /* missing or refused */ }
  }
  if (!resolveCreditsKey(pluginConfig)) for (const n of ["AGENT_KEY", "EVM_PRIVATE_KEY"]) {
    const k = String(process.env[n] || "").trim();
    cands.push(/^[0-9a-fA-F]{64}$/.test(k) ? `0x${k}` : k);
  }
  return cands.find((k) => WALLET_KEY_SHAPE.test(k)) || null;
}

/** Credits key precedence: plugin config > env > ~/.openclaw/agent402/credits.key.
 *  While pluginConfig.upstream is an address envKeysGoTo refuses, only the
 *  plugin config counts. */
export function resolveCreditsKey(pluginConfig = {}) {
  const fromCfg = typeof pluginConfig.creditsKey === "string" ? cleanCreditsKey(pluginConfig.creditsKey) : "";
  if (fromCfg) return fromCfg;
  if (!envKeysGoTo(pluginConfig.upstream)) return null;
  const fromEnv = cleanCreditsKey(process.env.AGENT402_CREDITS_KEY);
  if (fromEnv) return fromEnv;
  try { return cleanCreditsKey(readOwnFile(CREDITS_KEY_FILE())); } catch { /* missing or refused */ }
  return null;
}

/** The sentence to print when a key set in the environment or stored on this
 *  computer is not used, because pluginConfig.upstream (named by `from`) is an
 *  address envKeysGoTo refuses; "" when nothing is held back. */
export function heldKeysNotice(pluginConfig = {}, from = "upstream in the plugin config") {
  if (envKeysGoTo(pluginConfig.upstream) || resolveCreditsKey(pluginConfig) || resolveWalletKey(pluginConfig)) return "";
  const anywhere = { ...pluginConfig, upstream: undefined };
  const kind = resolveCreditsKey(anywhere) ? "credits key" : resolveWalletKey(anywhere) ? "wallet key" : "";
  if (!kind) return "";
  return `the ${kind} from the environment or stored on this computer is not used at ${pluginConfig.upstream}, because that address came from ${from}. To pay there with it, set the address with AGENT402_URL instead${from.startsWith("--") ? "" : `, or set ${kind === "credits key" ? "creditsKey" : "walletKey"} in the plugin config`}`;
}

// x402 wallet payment - optional (peer deps) and, when the wallet has a
// Permit2 allowance, METERED: the `upto` scheme authorizes a CEILING (the
// per-request quote) and the gateway settles actual usage plus a markup, the way a
// per-token router bills. Without the allowance it pays `exact` (the quote).
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_CAIP2 = "eip155:8453";
export const DEFAULT_BASE_RPC = "https://mainnet.base.org";
/** An RPC error in one line, without the RPC's address: it can hold an API
 *  key, or a key typed in its place. */
export const rpcErrorText = (e, rpc = "") => {
  const line = String(e?.shortMessage || e?.message || e).split("\n")[0];
  return (rpc ? line.replaceAll(rpc, "the RPC set") : line).slice(0, 200);
};
// Permit2 approvals are max-uint by convention; anything this large is "approved".
export const PERMIT2_READY_MIN = 10n ** 12n; // 1,000,000 USDC (6 decimals): a real approval, not dust

/** Which 402 accept to pay: upto on Base when the client can (settle-actual),
 *  else exact on Base, else the first the client supports. Pure. */
/** Per-call ceiling in USD, enforced in the accept selector so an over-cap quote
 *  is refused BEFORE anything is signed. @x402/core 2.23+ ships a $1
 *  pegged-assets default on every client; this package turns that off (it would
 *  refuse USDG and gave an opaque vendor error on any metered turn over $1) and
 *  carries its own ceiling under its own name. The default is $5, which covers
 *  every fixed price in the Agent402 catalog and the gateway's metered quote
 *  cap, so no call the gateway would serve is refused here while a runaway
 *  quote still stops before the wallet signs. `maxPerCallUsd`
 *  in the plugin config or AGENT402_MAX_PER_CALL_USD sets another; `0` or
 *  `off` turns it off. A value that does not read as a USD amount (text, a
 *  negative number, an empty string) keeps the default, and
 *  maxPerCallProblem names the setting so the proxy says so on stderr: a typo
 *  never removes the ceiling. allowUncappedPayments is still read (it once had
 *  to stand beside `off`) and changes nothing. */
export { DEFAULT_MAX_PER_CALL_USD } from "./spend.js";
import { DEFAULT_MAX_PER_CALL_USD } from "./spend.js";
export function uncappedAcknowledged(pluginConfig = {}) {
  if (pluginConfig.allowUncappedPayments != null) return pluginConfig.allowUncappedPayments === true || String(pluginConfig.allowUncappedPayments).trim().toLowerCase() === "true";
  return String(process.env.AGENT402_ALLOW_UNCAPPED_PAYMENTS ?? "").trim().toLowerCase() === "true";
}
/** Kept for callers of earlier releases: `off` needs no acknowledgment now. */
export const uncappedRefused = () => false;
/** A cap read under both of its names: the lower one, a value that does not
 *  parse counting as `bad`. AGENT402_MAX_USD_PER_DAY=0 lets nothing be paid, as
 *  in the other Agent402 packages; 0 under this package's own names is off. */
function lowestSet(names, bad) {
  const set = names.filter((n) => Object.prototype.hasOwnProperty.call(process.env, n)).map((name) => {
    const raw = process.env[name];
    return { name, raw: name === "AGENT402_MAX_USD_PER_DAY" && String(raw).trim() !== "" && Number(raw) === 0 ? "0.000001" : raw };
  });
  return set.sort((a, b) => (readCap(a.raw) ?? bad) - (readCap(b.raw) ?? bad))[0] ?? null;
}
/** The configured per-call value and where it came from, or null when unset. */
function capSetting(pluginConfig = {}) {
  if (pluginConfig.maxPerCallUsd != null) return { name: "maxPerCallUsd", raw: pluginConfig.maxPerCallUsd };
  return lowestSet(["AGENT402_MAX_PER_CALL_USD", "AGENT402_MAX_PER_CALL"], DEFAULT_MAX_PER_CALL_USD);
}
/** Infinity for 0 / off, the amount for a USD number, null when it does not parse. */
function readCap(raw) {
  const v = String(raw).trim().toLowerCase();
  if (v === "off") return Infinity;
  // "0x..." is a number to Number(): a key pasted here would be a cap nothing reaches.
  const n = v === "" || /^[+-]?0[xbo]/.test(v) ? NaN : Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return n === 0 ? Infinity : n;
}
/** The daily cap on signed amounts (UTC day) the `start` command applies by
 *  default; `dailyLimitUsd` in the plugin config, AGENT402_DAILY_LIMIT_USD or
 *  `--daily-limit` sets another, `0` or `off` turns it off. The plugin and the
 *  `proxy` command apply it only when one of those is set. */
export const DEFAULT_DAILY_LIMIT_USD = 10;
function dailySetting(pluginConfig = {}) {
  if (pluginConfig.dailyLimitUsd != null) return { name: "dailyLimitUsd", raw: pluginConfig.dailyLimitUsd };
  return lowestSet(["AGENT402_DAILY_LIMIT_USD", "AGENT402_MAX_USD_PER_DAY"], DEFAULT_DAILY_LIMIT_USD);
}
/** The daily cap in USD: the configured value, else `fallback` (Infinity =
 *  off). A value that does not parse keeps `fallback`'s finite default, or
 *  DEFAULT_DAILY_LIMIT_USD when the fallback is off: a typo never removes a cap. */
export function dailyLimitUsd(pluginConfig = {}, fallback = Infinity) {
  const set = dailySetting(pluginConfig);
  if (!set) return fallback;
  return readCap(set.raw) ?? (Number.isFinite(fallback) ? fallback : DEFAULT_DAILY_LIMIT_USD);
}
/** A one-line warning when the configured daily cap does not parse, else null. */
export function dailyLimitProblem(pluginConfig = {}) {
  const set = dailySetting(pluginConfig);
  if (!set || readCap(set.raw) != null) return null;
  return `[agent402-model-provider] ${set.name} is not a USD amount, 0 or "off"; keeping a daily cap`;
}
export function maxPerCallUsd(pluginConfig = {}) {
  const set = capSetting(pluginConfig);
  if (!set) return DEFAULT_MAX_PER_CALL_USD;
  return readCap(set.raw) ?? DEFAULT_MAX_PER_CALL_USD;
}
/** A one-line warning when the configured ceiling does not parse (the default
 *  then applies), else null. The value is never quoted. */
export function maxPerCallProblem(pluginConfig = {}) {
  const set = capSetting(pluginConfig);
  if (!set || readCap(set.raw) != null) return null;
  return `[agent402-model-provider] ${set.name} is not a USD amount, 0 or "off"; keeping the default $${DEFAULT_MAX_PER_CALL_USD} per-call ceiling`;
}
// The dollar value of an accept's quote is acceptUsd (./known-assets.js):
// the field the challenge's version signs (`amount` in v2, `maxAmountRequired`
// in v1) in base units over the KNOWN decimals of its asset, never a decimals
// value the seller sends, since the signer signs the raw amount. An accept in
// an asset outside the table, with no whole-number amount, or with both fields
// at different values, reads as null, and null is REFUSED under a finite
// ceiling: a quote we cannot price is not one we sign. After the payload is
// built, guardSignedAmount checks the amount actually signed against the same
// figure and the ceiling before anything is sent. An accept that asks to stay
// valid past MAX_VALIDITY_SECONDS (a day) is never a candidate, ceiling or no
// ceiling: the signed authorization would be a bearer claim for that long.
export function selectAccept(accepts, { preferUpto = true, maxUsd = Infinity, x402Version = undefined } = {}) {
  const offered = Array.isArray(accepts) ? accepts : [];
  const list = offered.filter((a) => !acceptValidityTooLong(a));
  if (offered.length && !list.length) throw new Error(`agent402-model-provider: every payment option asks to stay valid for more than ${MAX_VALIDITY_SECONDS} seconds; nothing was signed`);
  const pick = (preferUpto && list.find((a) => a?.scheme === "upto" && a?.network === BASE_CAIP2))
    || list.find((a) => a?.scheme === "exact" && a?.network === BASE_CAIP2) || list[0];
  // An accept with no amount its version signs cannot be paid at all (this is
  // a malformed offer, not a ceiling), so it is refused before the signer runs.
  if (pick && x402Version != null && acceptAmount(pick, x402Version) == null) {
    throw new Error("agent402-model-provider: the payment option names no amount its x402 version signs; nothing was signed");
  }
  if (pick && Number.isFinite(maxUsd)) {
    const usd = acceptUsd(pick, x402Version);
    if (usd == null || usd > maxUsd) {
      throw new Error(`agent402-model-provider: quote ${usd == null ? "unreadable" : `$${usd}`} exceeds the per-call ceiling $${maxUsd}; nothing was signed (raise maxPerCallUsd / AGENT402_MAX_PER_CALL_USD, or set it to 0 or \"off\", to allow it)`);
    }
  }
  return pick;
}
export const uptoReady = (allowance) => { try { return BigInt(allowance ?? 0) >= PERMIT2_READY_MIN; } catch { return false; } };

export async function resolvePayFetch(pluginConfig = {}, log = () => {}) {
  const pk = resolveWalletKey(pluginConfig);
  if (!pk) return null;
  const capProblem = maxPerCallProblem(pluginConfig);
  if (capProblem) console.error(capProblem);
  const maxUsd = maxPerCallUsd(pluginConfig);
  try {
    const [{ wrapFetchWithPayment, x402Client }, { privateKeyToAccount }, { toClientEvmSigner }, { registerExactEvmScheme }] = await Promise.all([
      import("@x402/fetch"), import("viem/accounts"), import("@x402/evm"), import("@x402/evm/exact/client"),
    ]);
    const account = privateKeyToAccount(pk);
    const signer = toClientEvmSigner(account);
    // Upto needs a Permit2 allowance on USDC (one approval transaction, ever).
    let upto = false;
    const baseRpc = String(pluginConfig.baseRpc || process.env.AGENT402_BASE_RPC || DEFAULT_BASE_RPC).trim();
    try {
      const [{ UptoEvmScheme, getPermit2AllowanceReadParams }, { createPublicClient, http }, { base }] = await Promise.all([import("@x402/evm/upto/client"), import("viem"), import("viem/chains")]);
      const pub = createPublicClient({ chain: base, transport: http(baseRpc) });
      const allowance = await pub.readContract(getPermit2AllowanceReadParams({ tokenAddress: USDC_BASE, ownerAddress: account.address }));
      upto = uptoReady(allowance);
      const client = new x402Client((v, accepts) => selectAccept(accepts, { preferUpto: upto, maxUsd, x402Version: v }));
      client.setSpendControls?.(false); // the vendor default ($1, its own default assets only) would refuse USDG and any quote over $1; selectAccept holds the accept that is signed to our own maxPerCallUsd instead
      guardSignedAmount(client, { allowance: () => maxUsd });
      registerExactEvmScheme(client, { signer });
      if (upto) client.register(BASE_CAIP2, new UptoEvmScheme(signer));
      log(upto
        ? `[agent402-model-provider] x402 wallet ${account.address}: paying actual usage plus the per-request fixed part (upto, Permit2 allowance present) on Base; exact elsewhere`
        : `[agent402-model-provider] x402 wallet ${account.address}: paying the per-request quote (exact). To pay actual usage plus the per-request fixed part instead, run \`agent402-model-provider permit2-approve\` once (one USDC approval transaction on Base; needs a little ETH for gas)`);
      return Object.assign(wrapFetchWithPayment(fetch, client), { x402Client: client, walletAddress: account.address });
    } catch (e) {
      // The allowance read or the upto scheme failed: exact still works.
      log(`[agent402-model-provider] upto unavailable (${rpcErrorText(e, baseRpc)}) - paying exact`);
      const client = new x402Client((v, accepts) => selectAccept(accepts, { preferUpto: false, maxUsd, x402Version: v }));
      client.setSpendControls?.(false); // the vendor default ($1, its own default assets only) would refuse USDG and any quote over $1; selectAccept holds the accept that is signed to our own maxPerCallUsd instead
      guardSignedAmount(client, { allowance: () => maxUsd });
      registerExactEvmScheme(client, { signer });
      return Object.assign(wrapFetchWithPayment(fetch, client), { x402Client: client, walletAddress: account.address });
    }
  } catch (e) {
    log(`[agent402-model-provider] x402 wallet payment unavailable (${e?.message || e}); reinstall agent402-model-provider, or use a credits key`);
    return null;
  }
}

let started = null;
let registeredOnce = false;

const plugin = {
  id: PLUGIN_ID,
  name: "Agent402",
  description: "Agent402 model provider: routed + explicit models at a flat per-call price, paid in USDC from a wallet, or with a credits key already issued.",
  register(api) {
    const cfg = api.pluginConfig || {};
    const port = Number(cfg.port) || DEFAULT_PORT;
    const { upstream, conflict } = resolveUpstream(cfg.upstream);
    const pricing = String(cfg.pricing || process.env.AGENT402_PRICING || "metered").toLowerCase() === "flat" ? "flat" : "metered";
    const log = (m) => api.logger?.info?.(m);
    api.registerProvider(buildProvider({ port }));
    if (!registeredOnce) {
      registeredOnce = true;
      api.registerService({
        id: "agent402-proxy",
        start: async () => {
          if (started) return;
          const badHome = homeProblem();
          if (badHome) throw new Error(`agent402-model-provider: ${badHome}`);
          if (conflict) log(`[agent402-model-provider] ${conflict}`);
          const held = heldKeysNotice(cfg);
          if (held) log(`[agent402-model-provider] ${held}`);
          const creditsKey = resolveCreditsKey(cfg);
          if (creditsKey && !isCreditsKeyForm(creditsKey)) log(`[agent402-model-provider] the credits key set here is not one (a402_ and the characters after it)${keySpaceNote(creditsKey)}, so calls will be refused: copy the whole key again, or run \`npx agent402-model-provider setup\`. The value is never printed.`);
          const payFetch = creditsKey ? null : await resolvePayFetch(cfg, log);
          try { setCachedRoutes(await loadRoutes(upstream, fetch, { pricing })); } catch (e) { log(`[agent402-model-provider] could not read the models yet: ${e?.message || e}`); }
          const dailyProblem = dailyLimitProblem(cfg);
          if (dailyProblem) log(dailyProblem);
          started = await startProxy({ upstream, creditsKey, payFetch, port, pricing, log, maxPerCallUsd: maxPerCallUsd(cfg), dailyLimitUsd: dailyLimitUsd(cfg), spendFile: Number.isFinite(dailyLimitUsd(cfg)) ? SPEND_FILE() : null });
          setActiveProxy(started);
          if (started.mode === "unpaid") log("[agent402-model-provider] no payment configured: run `agent402-model-provider setup` (a wallet key, or a credits key already issued) - paid calls will answer 402 until then");
        },
        stop: async () => { if (started) { await started.close(); started = null; setActiveProxy(null); } },
      });
    }
  },
};

export default plugin;
export { plugin, buildProvider, startProxy };
