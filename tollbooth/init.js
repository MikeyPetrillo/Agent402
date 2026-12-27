// `agent402-tollbooth init`: write a working config file for one site in one
// command, and the pieces the CLI reads it back with.
//
//   npx agent402-tollbooth init --upstream https://your-site.example \
//     --payto 0xYourWallet --facilitator https://your-facilitator.example
//   npx agent402-tollbooth --config tollbooth.env
//
// The file is KEY=VALUE lines of the same TOLLBOOTH_* settings the CLI reads
// from the environment (REFERENCE.md, "Environment variables"), with a fresh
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
import { parseAgentList, parseChargeList, presetAgents, DEFAULT_PRESET, resolveAgentLists, makeBotMatcher, parseFreePaths } from "./bots.js";
import { KNOWN_ENV, allowUnknownEnv, looksLikeOurs, nearestName, readPayTo } from "./settings.js";

// The preset `init` writes for a new site when none is given, and the one
// every build uses when none is set: training crawlers and AI search indexers
// pay, user-triggered fetchers (a person asking an assistant about one page)
// stay free.
export const INIT_DEFAULT_PRESET = DEFAULT_PRESET;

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
/** Where the counts and the record of payments are kept, beside where the gate is started. */
export const DEFAULT_STATS_FILE = "tollbooth-stats.json";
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
  const known = new Set(["upstream", "public-url", "payto", "price", "network", "facilitator", "mode", "port", "list", "out", "force", "charge-agents", "charge-known-free", "free-agents", "free-paths", "stats-file", "preset", "no-robots-check", "observe", "payment-required"]);
  const switches = new Set(["force", "charge-known-free", "no-robots-check", "observe", "payment-required"]);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw fail(`unexpected argument: ${a}`);
    const key = a.slice(2);
    if (!known.has(key)) {
      const near = nearestName(key, [...known]);
      throw fail(`unknown flag: ${a}${near ? ` (did you mean --${near}?)` : ""}`);
    }
    if (switches.has(key)) { out[key] = true; continue; }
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
  // Which groups of AI agents the list charges. A new config names one
  // always: the one given, else INIT_DEFAULT_PRESET (training+search).
  {
    const given = opts.preset !== undefined ? opts.preset : INIT_DEFAULT_PRESET;
    try { presetAgents(given); } catch { throw fail("--preset is training, training+search or all"); }
    const preset = String(given).trim().toLowerCase().replace(/\s+/g, "");
    if (!preset) throw fail("--preset is training, training+search or all");
    entries.push(["TOLLBOOTH_PRESET", preset]);
  }
  // Observe first: count who would be charged, charge nothing.
  if (opts.observe) entries.push(["TOLLBOOTH_OBSERVE", "true"]);
  // Who pays: tokens charged on top of the default list, and tokens exempt
  // from the charge (free wins over charge). Validated as the gate reads them.
  if (opts["charge-known-free"]) entries.push(["TOLLBOOTH_CHARGE_KNOWN_FREE", "true"]);
  for (const [flag, key] of [["charge-agents", "TOLLBOOTH_CHARGE_AGENTS"], ["free-agents", "TOLLBOOTH_FREE_AGENTS"]]) {
    if (opts[flag] === undefined) continue;
    let list;
    try { list = flag === "charge-agents" ? parseChargeList(opts[flag], `--${flag}`, { knownFree: Boolean(opts["charge-known-free"]) }) : parseAgentList(opts[flag], `--${flag}`); } catch (e) { throw fail(e.message); }
    if (!list.length) throw fail(`--${flag} takes a comma list of user-agent tokens, e.g. GPTBot,ClaudeBot`);
    entries.push([key, list.join(",")]);
  }
  // Paths every client reads free (unset: the gate's default list).
  if (opts["free-paths"] !== undefined) {
    let list;
    try { list = parseFreePaths(String(opts["free-paths"]), "--free-paths"); } catch (e) { throw fail(e.message); }
    entries.push(["TOLLBOOTH_FREE_PATHS", list.length ? list.join(",") : "off"]);
  }
  // The counts and the record of payments outlive a restart, unless told not to.
  if (String(opts["stats-file"] ?? "").trim().toLowerCase() !== "off") {
    const f = String(opts["stats-file"] ?? DEFAULT_STATS_FILE).trim();
    if (!f || /[\u0000-\u001f]/.test(f)) throw fail("--stats-file takes a file path, e.g. /var/lib/tollbooth/stats.json, or off");
    entries.push(["TOLLBOOTH_STATS_FILE", f]);
  }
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
    try { readPayTo(payTo, "--payto"); } catch (e) { throw fail(e.message); }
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
  // Payment strictness: a charged agent must pay, no proof-of-work on offer.
  if (opts["payment-required"]) {
    if (!opts.payto) throw fail("--payment-required needs --payto and --facilitator: without a way to take a payment, a charged agent would have no way through");
    entries.push(["TOLLBOOTH_PAYMENT_REQUIRED", "true"]);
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

/** Read KEY=VALUE lines. Comments and blank lines are skipped, `export ` in
 *  front is allowed, and one pair of surrounding quotes is removed. Answers
 *  { values, problems, notes }: the TOLLBOOTH_* settings and PORT; a sentence,
 *  with its line number, for each line that may have been meant as a setting
 *  and would be missed; and names that are left alone but look like one. */
export function readConfig(text, { allowUnknown = false } = {}) {
  const values = {}, problems = [], notes = [], first = Object.create(null); // name -> the line that set it
  const known = [...KNOWN_ENV, "PORT"];
  String(text || "").replace(/^\uFEFF/, "").split(/\r\n|\r|\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = /^(?:export\s+)?([^\s=:]+)\s*=(.*)$/.exec(line);
    if (!m) {
      // Said without its value, which may be a secret.
      const word = (/^(?:export\s+)?["']?([A-Za-z][A-Za-z0-9_]*)/.exec(line) || [])[1] || "";
      const near = known.includes(word) ? word : looksLikeOurs(word) ? nearestName(word, known) || "" : "";
      problems.push(near ? `line ${i + 1} is not read as a setting. Write it as ${near}=value` : `line ${i + 1} is not NAME=value. Fix it, or start it with # to make it a comment`);
      return;
    }
    const key = m[1];
    if (first[key]) {
      problems.push(`line ${i + 1} sets ${key} again: line ${first[key]} sets it too, and only one of them can count. Remove one`);
      return;
    }
    if (known.includes(key)) first[key] = i + 1;
    if (!known.includes(key)) {
      if (looksLikeOurs(key) || /^port$/i.test(key)) {
        const near = nearestName(key, known);
        const said = `line ${i + 1}: no setting is named ${key.slice(0, 60)}${near ? ` (did you mean ${near}?)` : ""}`;
        if (!allowUnknown) problems.push(said); else { notes.push(said); if (/^TOLLBOOTH_[A-Z0-9_]+$/.test(key)) values[key] = unquoted(m[2]); }
      } else if (known.includes(`TOLLBOOTH_${key.toUpperCase()}`)) notes.push(`line ${i + 1}: ${key} is not read. If it is meant for this gate, name it TOLLBOOTH_${key.toUpperCase()}`);
      return;
    }
    values[key] = unquoted(m[2]);
  });
  return { values, problems, notes };
}
const unquoted = (text) => {
  const v = text.trim();
  return v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) ? v.slice(1, -1) : v;
};

/** The settings in a config file's text: TOLLBOOTH_* and PORT, nothing else. */
export const parseConfig = (text) => readConfig(text, { allowUnknown: true }).values;

/** Load a config file into `env`, never over a key the environment already
 *  holds. Returns the keys it set. A file with a line that would be missed is
 *  refused: the error names each one (`problems`), and sets nothing. */
export function loadConfigInto(path, env = process.env, { warn = () => {} } = {}) {
  const text = readFileSync(path, "utf8");
  const allowed = allowUnknownEnv(env) || (!env.TOLLBOOTH_ALLOW_UNKNOWN && allowUnknownEnv(parseConfig(text)));
  const { values, problems, notes } = readConfig(text, { allowUnknown: allowed });
  if (problems.length) throw Object.assign(new Error(problems.join("; ")), { problems });
  notes.forEach(warn);
  const set = [];
  for (const [k, v] of Object.entries(values)) {
    if (env[k] === undefined || String(env[k]).trim() === "") { env[k] = v; set.push(k); }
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
  const get = (k) => entries.find(([key]) => key === k)?.[1];
  const preset = get("TOLLBOOTH_PRESET");
  const observing = get("TOLLBOOTH_OBSERVE") === "true";
  const strict = get("TOLLBOOTH_PAYMENT_REQUIRED") === "true";
  const lines = [`wrote ${out} (mode 0600; it holds a fresh TOLLBOOTH_SECRET and TOLLBOOTH_ADMIN_TOKEN)`];
  const how = opts.payto
    ? `${get("TOLLBOOTH_PRICE")} per request over x402${["base", "celo"].includes(get("TOLLBOOTH_NETWORK")) ? " and MPP" : ""}, settled by ${get("TOLLBOOTH_FACILITATOR_URL")}${strict ? "; payment is required, no proof-of-work is offered" : ", or a proof-of-work in its place"}`
    : "a proof-of-work per request (no money: add --payto and --facilitator to take USDC)";
  if (observing) lines.push(`observe mode: this config counts and charges nothing (TOLLBOOTH_OBSERVE=true). Remove that line from ${out} to start charging AI agents ${how}`);
  else lines.push(`charges AI agents ${how}`);
  if (opts.payto) lines.push("install the settlement packages once, in this folder: npm i @x402/express @x402/core @x402/evm");
  lines.push(`who pays: ${preset === "training+search" ? "training crawlers and AI search indexers; user-triggered fetchers (a person asking an assistant about one page) stay free" : preset === "training" ? "training crawlers; AI search indexers and user-triggered fetchers stay free" : "all three groups: training crawlers, AI search indexers and user-triggered fetchers"} (TOLLBOOTH_PRESET=${preset}${opts.preset === undefined ? ", the choice init makes for a new site" : ""}). To change it, edit that line or run init again with --preset training, --preset training+search or --preset all`);
  if (!opts.payto && !observing) lines.push("with proof-of-work only, a charged agent passes by solving the puzzle (a fraction of a second of CPU): the gate slows crawlers and counts them, it does not collect money");
  if (!publicUrl && opts.upstream) lines.push("no --public-url was given: the 402 names the address each request arrives at (its Host header). Behind a CDN or a proxy, run init again with --public-url https://your-site.example");
  if (get("TOLLBOOTH_STATS_FILE")) lines.push(`counts and the record of payments: ${get("TOLLBOOTH_STATS_FILE")}${get("TOLLBOOTH_STATS_FILE").startsWith("/") ? "" : ", in the folder you start the gate from"} (keep it across restarts; one gate per file)`);
  lines.push(`start it: npx agent402-tollbooth --config ${out}`);
  lines.push("dashboard: /__tollbooth on the gate. It is private: open it in a browser and sign in with the TOLLBOOTH_ADMIN_TOKEN from the file, or send the header Authorization: Bearer <token>");
  if (opts.payto) lines.push("this file is for the Node proxy, which settles the payment; the stock Cloudflare Worker and the Next.js template are proof-of-work only and take no USDC");
  if (listPaths.length) {
    const site = publicUrl || "https://<the public address agents reach this gate at>";
    lines.push(`listing: the gate serves ${DISCOVERY_PATH} naming ${listPaths.join(", ")}; once it is live at your public address, list it:`);
    lines.push(`  curl -X POST ${INDEX_REGISTER_URL} -H 'content-type: application/json' -d '{"origin":"${site}"}'`);
  }
  return { path, lines, entries, robotsCheck: !opts["no-robots-check"] };
}

// ---- robots.txt: does the gate charge an agent the site invites by name? ----

const ROBOTS_MAX_BYTES = 512 * 1024;
const ROBOTS_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+\-/]{0,59}$/;

/**
 * The agents a robots.txt allows by name: every User-agent a group names
 * (never "*") unless that group closes the whole site to it (a "Disallow: /"
 * or "Disallow: /*" with no Allow rule beside it). A group that only closes
 * some paths still invites the agent to the rest. Names are returned as
 * written, first spelling kept, at most 200; anything that is not a plain
 * product token is skipped (the file is someone else's text).
 * @param {string} text
 * @returns {string[]}
 */
export function robotsAllowedAgents(text) {
  const groups = [];
  let cur = null, inRules = false;
  for (const raw of String(text || "").slice(0, ROBOTS_MAX_BYTES).split(/\r\n|\r|\n/)) {
    const line = raw.split("#")[0].trim();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (!cur || inRules) { cur = { names: [], closed: false, allow: false }; groups.push(cur); inRules = false; }
      cur.names.push(value);
    } else if (cur && (field === "disallow" || field === "allow")) {
      inRules = true;
      if (field === "allow" && value) cur.allow = true;
      if (field === "disallow" && (value === "/" || value === "/*")) cur.closed = true;
    } else if (cur) inRules = true;
  }
  const out = [];
  const seen = new Set();
  for (const g of groups) {
    if (g.closed && !g.allow) continue;
    for (const name of g.names) {
      const key = name.toLowerCase();
      if (name === "*" || !ROBOTS_NAME.test(name) || seen.has(key)) continue;
      seen.add(key);
      out.push(name);
      if (out.length >= 200) return out;
    }
  }
  return out;
}

/**
 * Of the agents a robots.txt allows by name, the ones a gate with these
 * settings charges for sure: in "all" mode every one not on the free list;
 * otherwise the ones its user-agent list matches (the gate's own matcher, so
 * "Applebot" is not caught by "Applebot-Extended"), free list aside.
 * @returns {string[]}
 */
export function robotsConflicts(text, { mode = "bots", preset, chargeAgents, freeAgents } = {}) {
  const lists = resolveAgentLists({ preset, chargeAgents, chargeKnownFree: true, freeAgents });
  const charged = makeBotMatcher(lists.charged);
  const free = lists.free.length ? makeBotMatcher(lists.free) : () => false;
  return robotsAllowedAgents(text).filter((name) => !free(name) && (String(mode).toLowerCase() === "all" || charged(name)));
}

/** Fetch the site's robots.txt (bounded in time and size). Resolves to
 *  { url, text } or { url, error }; never throws. */
export async function readRobots(origin, { fetchImpl = globalThis.fetch, timeoutMs = 5000, userAgent = "agent402-tollbooth-init" } = {}) {
  let url;
  try { url = new URL("/robots.txt", origin).href; } catch { return { url: String(origin), error: "not a URL" }; }
  try {
    const r = await fetchImpl(url, { headers: { "user-agent": userAgent, accept: "text/plain,*/*;q=0.5" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (r.status === 404 || r.status === 410) return { url, text: "" };
    if (!r.ok) return { url, error: `HTTP ${r.status}` };
    // Read at most ROBOTS_MAX_BYTES, whatever the server sends.
    const chunks = [];
    let n = 0;
    if (r.body && typeof r.body.getReader === "function") {
      const reader = r.body.getReader();
      while (n < ROBOTS_MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        n += value.byteLength;
      }
      try { await reader.cancel(); } catch { /* already closed */ }
      return { url, text: new TextDecoder("utf-8").decode(Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, ROBOTS_MAX_BYTES)) };
    }
    return { url, text: String(await r.text()).slice(0, ROBOTS_MAX_BYTES) };
  } catch (e) {
    return { url, error: String(e?.cause?.code || e?.name || e?.message || e).slice(0, 80) };
  }
}

/**
 * The advice `init` prints after it wrote the file: the agents the site's
 * robots.txt allows by name that this config charges, and how to leave them
 * free. Advice only: it changes nothing, and a robots.txt that cannot be read
 * is one line saying so. The site is the public address when one was given,
 * else the upstream; with neither there is nothing to read and no line.
 * @param {Array<[string, string]>} entries the config init wrote
 * @returns {Promise<string[]>}
 */
export async function robotsAdvice(entries, { fetchImpl, timeoutMs } = {}) {
  const get = (k) => entries.find(([key]) => key === k)?.[1];
  const site = get("TOLLBOOTH_RESOURCE_BASE") || get("TOLLBOOTH_UPSTREAM");
  if (!site) return [];
  let read = await readRobots(site, { fetchImpl, timeoutMs });
  // The public address may not answer yet (the gate that will stand there is
  // not running): the site behind it holds the same file.
  const upstream = get("TOLLBOOTH_UPSTREAM");
  if (read.error && upstream && upstream !== site) {
    const behind = await readRobots(upstream, { fetchImpl, timeoutMs });
    if (!behind.error) read = behind;
  }
  if (read.error) return [`note: could not read ${read.url} (${read.error}), so the check of who it allows by name was skipped; the config is written and unchanged`];
  const mode = get("TOLLBOOTH_MODE") || "bots";
  const conflicts = robotsConflicts(read.text, { mode, preset: get("TOLLBOOTH_PRESET"), chargeAgents: get("TOLLBOOTH_CHARGE_AGENTS"), freeAgents: get("TOLLBOOTH_FREE_AGENTS") });
  if (!conflicts.length) return [];
  const shown = conflicts.slice(0, 30);
  const more = conflicts.length - shown.length;
  // The flag replaces the list, so the suggestion carries the entries the
  // config already has, then the new ones.
  const already = parseAgentList(get("TOLLBOOTH_FREE_AGENTS"), "TOLLBOOTH_FREE_AGENTS");
  const have = new Set(already.map((t) => t.toLowerCase()));
  const mergedFree = [...already, ...shown.filter((t) => !have.has(t.toLowerCase()))];
  const lines = [
    `warning: ${read.url} allows these agents by name, and this gate charges them: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`,
    "  an agent that does not pay or solve the proof-of-work gets the 402 and not the page, so the site may lose the visits that file invites",
    `  to leave them free, run init again with: --free-agents "${mergedFree.join(",")}"${more > 0 ? " (and the rest)" : ""}${already.length ? ` (your ${already.length} existing entr${already.length > 1 ? "ies are" : "y is"} kept in that list)` : ""}`,
  ];
  if (mode !== "all") {
    const narrower = ["training", "training+search"].map((p) => [p, robotsConflicts(read.text, { mode, preset: p, chargeAgents: get("TOLLBOOTH_CHARGE_AGENTS"), freeAgents: get("TOLLBOOTH_FREE_AGENTS") }).length])
      .filter(([, n]) => n < conflicts.length);
    if (narrower.length) lines.push(`  or charge fewer groups: ${narrower.map(([p, n]) => `--preset ${p} (${n === 0 ? "charges none of them" : `still charges ${n} of them`})`).join("; ")}`);
  }
  if (get("TOLLBOOTH_OBSERVE") !== "true") lines.push("  to measure first, run init again with --observe (or start with TOLLBOOTH_OBSERVE=true): no 402 is sent and /__tollbooth shows who would be charged");
  return lines;
}
