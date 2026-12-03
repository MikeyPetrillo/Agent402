// `agent402-tollbooth init`: write a working config file for one site in one
// command, and the pieces the CLI reads it back with.
//
//   npx agent402-tollbooth init --upstream https://your-site.example \
//     --payto 0xYourWallet --facilitator https://your-facilitator.example
//   npx agent402-tollbooth --config tollbooth.env
//
// The file is KEY=VALUE lines of the same TOLLBOOTH_* settings the CLI reads
// from the environment (README, "Environment variables"), with a fresh
// TOLLBOOTH_SECRET and TOLLBOOTH_ADMIN_TOKEN, written 0600. A setting already
// in the environment wins over the file, so a deploy can still override one.
//
// Listing (TOLLBOOTH_LIST_PATHS): the gate serves a discovery document at
// /.well-known/x402 naming those paths at the gate's own price, so an x402
// index (Agent402's included: POST https://agent402.tools/api/index/register)
// can list the site. It is served only while the gate settles payments, and
// it charges the index's own paywall probe and router (Agent402-Probe,
// Agent402-Router) like any other agent, so the listed price is what a buyer
// is asked to pay.
import { randomBytes } from "node:crypto";

/** `s` without its trailing slashes, in one backward scan. A `/\/+$/` regex
 *  retries from every slash of a long run that does not end the string, so
 *  a value of many slashes followed by one other character takes time
 *  quadratic in its length; this loop is linear whatever the input. */
function trimTrailingSlashes(s) {
  const t = String(s);
  let end = t.length;
  while (end > 0 && t.charCodeAt(end - 1) === 47) end--;
  return t.slice(0, end);
}
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";

export const DEFAULT_CONFIG_FILE = "tollbooth.env";
export const DISCOVERY_PATH = "/.well-known/x402";
export const INDEX_REGISTER_URL = "https://agent402.tools/api/index/register";
// The user-agent tokens of an x402 index's paywall probe and router: charged
// on a listed gate, so the probe reads the 402 the listing promises.
export const LISTING_AGENT_TOKENS = Object.freeze(["Agent402-Probe", "Agent402-Router"]);
// Chain names init accepts (the CLI's own list, index.js CLI_NETWORKS).
const NETWORKS = {
  base: "eip155:8453", "base-sepolia": "eip155:84532", polygon: "eip155:137", arbitrum: "eip155:42161",
  optimism: "eip155:10", avalanche: "eip155:43114", celo: "eip155:42220", sei: "eip155:1329", monad: "eip155:143",
};
const TESTNET_FACILITATOR = "https://x402.org/facilitator";

const fail = (msg) => Object.assign(new Error(msg), { usage: true });

/** The CAIP-2 id of a network name or raw eip155 id, or null. */
export function networkId(name) {
  const n = String(name || "base").trim().toLowerCase();
  return /^eip155:\d+$/.test(n) ? n : NETWORKS[n] || null;
}

/** Parse `init` flags: --name value pairs. Unknown flags are refused. */
export function parseInitArgs(argv) {
  const known = new Set(["upstream", "public-url", "payto", "price", "network", "facilitator", "mode", "port", "list", "out", "force"]);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw fail(`unexpected argument: ${a}`);
    const key = a.slice(2);
    if (!known.has(key)) throw fail(`unknown flag: ${a}`);
    if (key === "force") { out.force = true; continue; }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw fail(`${a} needs a value`);
    out[key] = v;
    i++;
  }
  return out;
}

/**
 * The config for one site, validated: { entries: [[KEY, value]], listPaths }.
 * Throws an Error naming the bad option.
 */
export function buildInitConfig(opts = {}, { secret = randomBytes(32).toString("hex"), adminToken = randomBytes(24).toString("hex") } = {}) {
  const entries = [];
  const upstream = opts.upstream ? trimTrailingSlashes(String(opts.upstream).trim()) : "";
  if (upstream) {
    let u;
    try { u = new URL(upstream); } catch { throw fail(`--upstream is not a URL: ${upstream}`); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw fail("--upstream must be an http or https URL");
    entries.push(["TOLLBOOTH_UPSTREAM", upstream]);
  }
  if (opts["public-url"]) {
    const pub = trimTrailingSlashes(String(opts["public-url"]).trim());
    let u;
    try { u = new URL(pub); } catch { throw fail(`--public-url is not a URL: ${pub}`); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw fail("--public-url must be an http or https URL");
    entries.push(["TOLLBOOTH_RESOURCE_BASE", pub]);
  }
  entries.push(["TOLLBOOTH_SECRET", secret]);
  entries.push(["TOLLBOOTH_ADMIN_TOKEN", adminToken]);
  const mode = String(opts.mode || "bots").toLowerCase();
  if (!["bots", "all", "strict"].includes(mode)) throw fail("--mode is bots, all or strict");
  entries.push(["TOLLBOOTH_MODE", mode]);
  const price = String(opts.price || "$0.001").trim();
  if (!/^\$?(0|[1-9]\d*)(\.\d{1,6})?$/.test(price) || Number(price.replace("$", "")) <= 0) throw fail(`--price is a dollar amount above zero, e.g. $0.001 (got ${price})`);
  const priceText = price.startsWith("$") ? price : `$${price}`;
  entries.push(["TOLLBOOTH_PRICE", priceText]);
  if (opts.port !== undefined) {
    const p = Number(opts.port);
    if (!Number.isInteger(p) || p < 0 || p > 65535) throw fail("--port is 0 to 65535");
    entries.push(["PORT", String(p)]);
  }
  let listPaths = [];
  if (opts.payto) {
    const payTo = String(opts.payto).trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) throw fail("--payto is an EVM address (0x and 40 hex characters)");
    const rawNet = String(opts.network || "base").trim().toLowerCase();
    if (!networkId(rawNet)) throw fail(`--network is one of ${Object.keys(NETWORKS).join(", ")} or eip155:<chainId>`);
    const facilitator = opts.facilitator ? String(opts.facilitator).trim() : (rawNet === "base-sepolia" ? TESTNET_FACILITATOR : "");
    if (!facilitator) throw fail("--payto needs --facilitator: a facilitator that settles payments on your network (base-sepolia defaults to the x402.org test facilitator). Without one the gate can only advertise a price nobody can pay.");
    try { const f = new URL(facilitator); if (f.protocol !== "https:" && f.protocol !== "http:") throw new Error(); } catch { throw fail(`--facilitator is not an http or https URL: ${facilitator}`); }
    entries.push(["TOLLBOOTH_PAYTO", payTo], ["TOLLBOOTH_NETWORK", rawNet], ["TOLLBOOTH_FACILITATOR_URL", facilitator]);
    if (opts.list) {
      listPaths = String(opts.list).split(",").map((s) => s.trim()).filter(Boolean);
      for (const p of listPaths) {
        if (!/^\/[A-Za-z0-9._~\-/%]*$/.test(p) || p === "/" || p.startsWith(DISCOVERY_PATH)) throw fail(`--list takes paths on your site other than "/", e.g. /articles,/docs (got ${p})`);
      }
      entries.push(["TOLLBOOTH_LIST_PATHS", listPaths.join(",")]);
    }
  } else if (opts.list) {
    throw fail("--list needs --payto and --facilitator: a site is listed only while its gate settles payments");
  }
  return { entries, listPaths };
}

/** The config file's text. */
export function renderConfig(entries) {
  const lines = [
    "# agent402-tollbooth config, written by `agent402-tollbooth init`.",
    "# Start the gate with: npx agent402-tollbooth --config <this file>",
    "# A setting already in the environment wins over this file. Keep it private:",
    "# TOLLBOOTH_SECRET and TOLLBOOTH_ADMIN_TOKEN are secrets.",
  ];
  for (const [k, v] of entries) lines.push(`${k}=${v}`);
  return `${lines.join("\n")}\n`;
}

/** Parse KEY=VALUE lines (comments and blank lines skipped; one pair of
 *  surrounding quotes removed). Only TOLLBOOTH_* keys and PORT are read. */
export function parseConfig(text) {
  const out = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^(TOLLBOOTH_[A-Z0-9_]+|PORT)$/.test(key)) continue;
    let v = line.slice(eq + 1).trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    out[key] = v;
  }
  return out;
}

/** Load a config file into `env`, never over a key the environment already
 *  holds. Returns the keys it set. */
export function loadConfigInto(path, env = process.env) {
  const parsed = parseConfig(readFileSync(path, "utf8"));
  const set = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (env[k] === undefined || env[k] === "") { env[k] = v; set.push(k); }
  }
  return set;
}

/** The discovery document a listed gate serves at /.well-known/x402. */
export function discoveryDocument({ base, paths, price, network, payTo, asset = "USDC", description = "Paid access for automated clients (agent402-tollbooth)" }) {
  const origin = trimTrailingSlashes(base || "");
  const caip2 = networkId(network);
  return {
    x402Version: 2,
    name: (() => { try { return new URL(origin).host; } catch { return origin; } })(),
    origin,
    resources: paths.map((p) => ({
      resource: `${origin}${p}`,
      method: "GET",
      description,
      price,
      accepts: [{ scheme: "exact", network: caip2, price, payTo, asset }],
    })),
  };
}

/** Whether something other than a symbolic link is at `path` (the path
 *  itself, never what a link names). A link, dangling or not, is left to
 *  writeSecretFile, which refuses it by name. */
function presentAt(path) {
  try { return !lstatSync(path).isSymbolicLink(); } catch (e) { if (e?.code === "ENOENT") return false; throw e; }
}

/** Write the secrets file at `path` as 0600, never through a symbolic link.
 *  A new file is created exclusively. A file already there (replaced only
 *  with `force`) is never rewritten in place: the new contents go into a
 *  fresh 0600 file this process creates beside it, which is then renamed
 *  over it, so the result is owned by whoever ran init and no earlier owner
 *  or open descriptor of the old file can read the new secrets. Throws a
 *  usage error naming `label` on a link or on anything that is not a
 *  regular file. */
export function writeSecretFile(path, data, { force = false, label = path } = {}) {
  let st = null;
  try { st = lstatSync(path); } catch (e) { if (e?.code !== "ENOENT") throw e; }
  if (st?.isSymbolicLink()) throw fail(`${label} is a symbolic link; refusing to write the secrets through it (remove it, or pass --out with a plain file path)`);
  if (st && !st.isFile()) throw fail(`${label} exists and is not a regular file`);
  if (st && !force) throw fail(`${label} already exists; pass --force to replace it`);
  const noFollow = fsConstants.O_NOFOLLOW || 0;
  const createFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;
  const writeAll = (fd) => {
    if (!fstatSync(fd).isFile()) throw fail(`${label} exists and is not a regular file`);
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    const buf = Buffer.from(String(data), "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  };
  const linkRefusal = (e) => {
    if (e?.code === "ELOOP" || e?.code === "EMLINK") return fail(`${label} is a symbolic link; refusing to write the secrets through it (remove it, or pass --out with a plain file path)`);
    if (e?.code === "EEXIST") return fail(`${label} already exists; pass --force to replace it`);
    return e;
  };
  if (!st) {
    let fd;
    try { fd = openSync(path, createFlags, 0o600); } catch (e) { throw linkRefusal(e); }
    try { writeAll(fd); } finally { closeSync(fd); }
    return;
  }
  // Replace: a fresh file of our own beside the old one, renamed over it.
  const slash = path.lastIndexOf("/");
  const tmp = `${slash >= 0 ? path.slice(0, slash + 1) : ""}.${path.slice(slash + 1)}.${randomBytes(6).toString("hex")}.tmp`;
  let fd;
  try { fd = openSync(tmp, createFlags, 0o600); } catch (e) { throw linkRefusal(e); }
  let done = false;
  try {
    try { writeAll(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    done = true;
  } finally {
    if (!done) { try { unlinkSync(tmp); } catch { /* already gone */ } }
  }
}

/** `init`: write the file. Returns the lines to print. */
export function runInit(argv, { cwd = process.cwd(), write = writeSecretFile, exists = presentAt } = {}) {
  const opts = parseInitArgs(argv);
  const { entries, listPaths } = buildInitConfig(opts);
  const out = opts.out || DEFAULT_CONFIG_FILE;
  const path = out.startsWith("/") ? out : `${trimTrailingSlashes(cwd)}/${out}`;
  if (exists(path) && !opts.force) throw fail(`${out} already exists; pass --force to replace it`);
  write(path, renderConfig(entries), { mode: 0o600, force: Boolean(opts.force), label: out });
  const publicUrl = entries.find(([k]) => k === "TOLLBOOTH_RESOURCE_BASE")?.[1] || null;
  const lines = [`wrote ${out} (mode 0600; it holds a fresh TOLLBOOTH_SECRET and TOLLBOOTH_ADMIN_TOKEN)`];
  if (opts.payto) lines.push(`charges AI agents ${entries.find(([k]) => k === "TOLLBOOTH_PRICE")[1]} per request over x402 and MPP, settled by ${entries.find(([k]) => k === "TOLLBOOTH_FACILITATOR_URL")[1]}; install the settlement packages once: npm i @x402/express @x402/core @x402/evm`);
  else lines.push("charges AI agents with proof-of-work only; add --payto and --facilitator to take USDC");
  lines.push(`start it: npx agent402-tollbooth --config ${out}`);
  if (listPaths.length) {
    const site = publicUrl || "https://<the public address agents reach this gate at>";
    lines.push(`listing: the gate serves ${DISCOVERY_PATH} naming ${listPaths.join(", ")}; once it is live at your public address, list it:`);
    lines.push(`  curl -X POST ${INDEX_REGISTER_URL} -H 'content-type: application/json' -d '{"origin":"${site}"}'`);
  }
  return { path, lines, entries };
}
