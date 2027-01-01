#!/usr/bin/env node
// Agent402 MCP server, exposes the agent402.tools catalog (500+ pay-per-call
// web tools) to any MCP client (Claude, ChatGPT, custom agents) and settles
// payment underneath, so the model never sees the 402 dance:
//
//   • AGENT_KEY=0x…          pay in USDC via x402 on the EVM chains (Base and the others in known-assets.js)
//   • SOLANA_AGENT_KEY=base58 pay in USDC via x402 on Solana
//   • no key                  pay with compute (proof-of-work) on the eligible tools
//
// The full catalog is too large to register as individual MCP tools, so the
// high-value tools are first-class and everything else is reachable through
// search_tools + call_tool.
//
// Config (env):
//   AGENT402_URL          target service (default https://agent402.tools)
//   AGENT_KEY             hex private key of a funded EVM wallet (USDC on Base or another EVM chain in known-assets.js), optional;
//                         with or without 0x. Unset, the key `npx agent402-mcp setup` stored is read
//                         from the OS keychain (./key-store.js; AGENT402_KEY_STORE=off skips it)
//   SOLANA_AGENT_KEY      base58 (or JSON byte-array) secret key of a funded Solana wallet (USDC on Solana), optional
//   AGENT402_SOLANA_RPC_URL  an https Solana RPC a Solana payment is built from (./solana-rpc.js);
//                         unset, a public Solana RPC whose terms allow automated use; never printed
//   AGENT402_TOOLS        comma-separated slugs to expose first-class (overrides default)
//   AGENT402_MAX_PER_CALL refuse any single call priced above this many USD (default 5; 0 or off disables)
//   AGENT402_CREDITS_KEY  a prepaid credits key (a402_...); pays per successful call with no wallet,
//                         on Agent402's own services only (outside-seller routes need a wallet)
//   AGENT402_PREFER_POW   whether the pure-CPU tools run free through proof-of-work: on by default with
//                         only a credits key, off by default with a wallet
//   AGENT402_BUDGET       optional hard cap on total USD spent this session (no cap by default)
//   AGENT402_MAX_USD_PER_DAY / AGENT402_MAX_USD_PER_MONTH
//                         optional caps per UTC day / month that hold across restarts (./spend-ledger.js)
//   AGENT402_INPUT_DIRS   more folders (absolute, path-list separated) a tool field that takes an
//                         image may read a local file from (./local-files.js); the media folder
//                         and the working folder are read by default
//   AGENT402_OUTPUT_DIR   where media answers are written (./media-output.js); AGENT402_MEDIA_INLINE=1
//                         returns them inline instead; an image up to AGENT402_MEDIA_INLINE_MAX_BYTES
//                         (default 1 MB) is also inline beside its file
//   AGENT402_SHOW_ROUTER  "1" lists router.execute and sellers.list without a wallet (both are listed
//                         when a wallet or credits key is set)
//   AGENT402_OUTSIDE_MAX_PER_CALL / _PER_DAY / _PER_SELLER_DAY / AGENT402_OUTSIDE_AUTO_USD
//                         caps for pay.fetch's payments to outside sellers (./outside-caps.js;
//                         defaults $0.50, $5, $2, and pay without asking below $0.05, known sellers only)
//   AGENT402_OUTSIDE_SESSIONS  when pay.fetch opens an MPP session (./mpp-session-pay.js): "only"
//                         (default), "prefer" or "off"; AGENT402_TEMPO_RPC_URL names the Tempo RPC
//                         (a session's opening transaction, and the wallet's Tempo token balances)
//   AGENT402_PURCHASE_RECORD_URL  the https address of a record of outside purchases you choose (unset:
//                         none). pay.fetch sends it the URL it is about to call, without the query,
//                         and the method, and shows the day of the last delivery it has (./seller-check.js)
//   AGENT402_ALLOW_PRIVATE_URLS  "1" lets pay.fetch reach a private or loopback address
//   AGENT402_LINK_PAY     "on" lets pay.fetch pay an MPP card seller through your own Link CLI session
//                         (./link-pay.js; you approve each payment in Link); AGENT402_LINK_CLI names the CLI
//   AGENT402_TELEMETRY    "off": no anonymous install id is made or sent (./install-id.js)
//   AGENT402_NETWORKS     pay only on these chains, in catalog calls and pay.fetch; the order decides
//                         between options of equal price (e.g. "robinhood" for USDG on Robinhood
//                         Chain, "base,solana", or a raw CAIP-2 like eip155:4663), optional
import { format } from "node:util";
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { PURCHASE_RECORD_ENV } from "./seller-check.js";
import { quoteOf, guardSigning, signedExpirySeconds, MAX_VALIDITY_SECONDS, knownAsset } from "./known-assets.js";
import { sessionMode as sessionModeOf, otherServersHeld } from "./mpp-session-pay.js";
import { exactBeforeUpto, unpayableSchemes, uptoClientOf, DEFAULT_BASE_RPC_URL, permit2ApprovalMissing, sponsoredPermitOf, signedSchemes, ownUptoUsd, receiptKeysLoader, receiptKeysTrusted, OWN_RECEIPT_HEADER } from "./x402-schemes.js";
import { parseNetworkPrefs, withNetworkPreference, distrustFetch, networkHintOf, NETWORK_HINT_HEADER, unknownNetworks, isUnknownNetwork, unknownNetworksText, networkExcludedText } from "./networks.js";
import { fetchDiscovery, discoveryFailure, getDiscoveryJson, jsonOf, bodyTextOf } from "./discovery.js";
import { awaitJob, shouldRequestAsync, AsyncJobPendingError, DEFAULT_ASYNC_TIMEOUT_MS, jobState } from "./async-job.js";
import { solvePowAsync } from "./pow-solver.js";
// The hosted connector's serve-time screen for seller-written names, shipped as
// a byte-identical copy of src/listing-text.js and its three leaves.
import { serveSellerRow, sellerRowMarker, joinSellerNamesForServe, fencedSellerData, SELLER_DATA_LEAD, withSellerProvidedNote } from "./listing-text.js";
/** An answer that quotes outside sellers' text: the JSON in the text content
 *  sits inside a fence under a lead line that says the seller text is data;
 *  structuredContent is the object (the hosted connector's rule). */
const sellerDataResult = (raw) => { const obj = withSellerProvidedNote(raw); return mcpJsonResult(obj, `${SELLER_DATA_LEAD}\n${fencedSellerData(obj)}`); };
// The hosted connector's tool fingerprint, a byte-identical copy of src/tool-fingerprint.js.
import { withFingerprints } from "./tool-fingerprint.js";
import { callPriceLabel, quotedFields } from "./quoted-from.js";
import { normalizeEvmKey, evmKeyOrNull, walletKeyError } from "./wallet-key.js";
import { configDir } from "./config-dir.js";
import { ledgerFromEnv } from "./spend-ledger.js";
import { outsideCapsFromEnv, sellerKeys } from "./outside-caps.js";
import { createHeldPayments } from "./held-payments.js";
import { createUnread, UNREAD_MS } from "./unread.js";
import { delivered, callerGone, whenCallerGone, whenReplied, DeliveringTransport } from "./delivery.js";
import { wholeAnswer } from "./whole-answer.js";
import { join as joinPath } from "node:path";
import { solanaRpcUrlOf, registerSolanaExact, PUBLIC_SOLANA_RPC_URL } from "./solana-rpc.js";
import { createPayAny, noGas, payFetchDescription, purchaseRecordProblem, purchaseRecordUnusedText } from "./pay-any.js";
import { createLinkPayer, linkPayEnabled } from "./link-pay.js";
import { keyStoreKind, readStoredKey, keyFileProblem, CREDITS_SLOT } from "./key-store.js";
import { missingRequired, inputAliasesOf, inputSchemaOf, requiredCheckOf, servedInputOf } from "./required-fields.js";
import { resolveLocalFiles, inputRoots, localFilesReport } from "./local-files.js";
import { mediaInline, inlineImageMaxBytes, chooseOutputDir, plannedOutputDir, saveMedia, FOLDER_CHANGED, extractMediaFields, isBinaryBody, bareType, sniffType, savedLine } from "./media-output.js";
import { mintFundLink, FUND_CAIP_BY_NETWORK } from "./fund-link.js";
import { serviceUrlSetting, usageText, unknownCommandText, powSetting, pasteCommand, creditsKeyText, walletKeyAlias, packageVersion, COMMAND_NAMES, FIRST_FLAGS, folderSettingProblem, hideKeyLikePaths, misplacedValues } from "./settings.js";
import { shownNetwork, withoutSellerText } from "./seller-words.js";
import { createBalanceReader, balanceLine, knownShort, usdLabel, BASE_CAIP2, SOLANA_CAIP2, createCoinReader, withCoveredNetwork, shortText, coveredOption, coveredText, networkName } from "./wallet-balance.js";
// MCP SDK v2 (@modelcontextprotocol/server, pinned exactly in package.json).
// Handlers are registered by method name. The server answers the 2024-11-05
// through 2025-11-25 revisions it did under SDK v1, and the SDK lifts every
// io.modelcontextprotocol/* key out of params._meta before a handler runs, so
// a handler that needs one reads it from the raw message (this server reads
// none: progressToken is not such a key).
import { Server, ProtocolError, ProtocolErrorCode as ErrorCode } from "@modelcontextprotocol/server";
import { SEARCH_NOTICE, REQUEST_NOTICE,
  FLAGSHIP_MCP_NAMES,
  FORMER_FLAGSHIP_MCP_NAMES,
  META_MCP_NAMES,
  resolveListedName,
  PAY_MCP_NAMES,
  PAY_OUTPUT_SCHEMAS,
  FLAGSHIP_OUTPUT_SCHEMAS,
  META_OUTPUT_SCHEMAS,
  MCP_SERVER_DESCRIPTION,
  MCP_SERVER_WEBSITE,
  mcpJsonResult,
  outputSchemaFromExample,
  mcpInitializeInstructions,
  hostedConnectorWiresFor,
  toolInputBoundRefusal,
  AGENT402_MCP_VERSION, afterVersionChangeText,
  listedDescription, humanTitle,
} from "./output-schemas.js";

// The one-click desktop bundle (.mcpb, ./build-bundle.js) maps each optional
// setting to an environment variable; a host may pass one the user left empty
// as its own unfilled placeholder, which is read here as unset.
for (const [k, v] of Object.entries(process.env)) if (/^\$\{user_config\.[A-Za-z0-9_]+\}$/.test(String(v))) delete process.env[k];

// A protocol error whose message starts "MCP error <code>: ", as SDK v1's
// McpError wrote it, so every error answer reads as it did before the move.
class McpError extends ProtocolError {
  constructor(code, message, data) { super(code, `MCP error ${code}: ${message}`, data); }
}

// `npx agent402-mcp --help` (or -h) prints the usage and exits 0, and
// `--version` (or -v) the version; the server below never starts and nothing
// is fetched.
const USAGE = usageText(AGENT402_MCP_VERSION);
if (process.argv[2] === "--help" || process.argv[2] === "-h") {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
// `--version` (or -v) prints the package version and exits 0, like --help.
if (process.argv[2] === "--version" || process.argv[2] === "-v") {
  process.stdout.write(`${AGENT402_MCP_VERSION}\n`);
  process.exit(0);
}
// Every command answers --help (or -h), anywhere after its name, with its own
// usage and exit 0, here and before the command runs: nothing is asked for,
// read, stored, written or fetched. (`setup --help` used to open the key
// prompt.) A command added below gets its line here; ./test-help.js runs
// --help and -h on every command the usage above names.
const COMMAND_USAGE = {
  setup: async () => (await import("./setup.js")).SETUP_USAGE,
  init: async () => (await import("./init.js")).INIT_USAGE,
  upgrade: async () => (await import("./init.js")).UPGRADE_USAGE,
  receipts: async () => (await import("./receipt-log.js")).RECEIPTS_USAGE,
  wallet: async () => (await import("./wallet-new.js")).WALLET_USAGE,
  login: async () => (await import("./login.js")).loginUsage(),
};
if (Object.hasOwn(COMMAND_USAGE, process.argv[2]) && process.argv.slice(3).some((a) => a === "--help" || a === "-h")) {
  process.stdout.write(`${await COMMAND_USAGE[process.argv[2]]()}\n`);
  process.exit(0);
}
// A config folder that reads as a key is refused before anything is made or
// printed with it.
{
  const problem = folderSettingProblem("AGENT402_CONFIG_DIR", process.env.AGENT402_CONFIG_DIR);
  if (problem) { process.stderr.write(`[agent402-mcp] ${problem}\n`); process.exit(1); }
  hideKeyLikePaths(misplacedValues());
}
// `npx agent402-mcp setup` stores the wallet key and prints the client config
// (./setup.js); the server below never starts.
if (process.argv[2] === "setup") {
  const { runSetup } = await import("./setup.js");
  process.exit(await runSetup({ argv: process.argv.slice(3) }));
}
// `npx agent402-mcp login` signs in with the emailed code and stores a credits
// key for the buyer's prepaid balance (./login.js); the key is never printed
// unless asked, no card is asked for, and the server below never starts.
if (process.argv[2] === "login") {
  const { runLogin } = await import("./login.js");
  process.exit(await runLogin({ argv: process.argv.slice(3) }));
}
// `npx agent402-mcp init` sets the package up for Claude Code, Codex, Grok Build
// and OpenCode, makes a fresh wallet only when asked, and proves the setup
// with one free proof-of-work call (./init.js); the server below never starts.
if (process.argv[2] === "init") {
  const { runInit } = await import("./init.js");
  process.exit(await runInit({ argv: process.argv.slice(3) }));
}
// `npx agent402-mcp upgrade` moves the user-level agent402 entry in
// ~/.claude.json to this version, keeping its env (./init.js runUpgrade).
if (process.argv[2] === "upgrade") {
  const { runUpgrade } = await import("./init.js");
  process.exit(await runUpgrade({ argv: process.argv.slice(3) }));
}
// `npx agent402-mcp receipts` prints the local log of outside-seller payments
// (./receipt-log.js); the server below never starts and nothing is fetched.
if (process.argv[2] === "receipts") {
  const { runReceipts } = await import("./receipt-log.js");
  const { configDir: dirOf } = await import("./config-dir.js");
  process.exit(runReceipts({ dir: dirOf(), argv: process.argv.slice(3) }));
}
// `npx agent402-mcp wallet new` makes a fresh wallet key here, stores it the
// same way and prints the address and config (./wallet-new.js); the key is
// never printed and the server below never starts.
if (process.argv[2] === "wallet") {
  const { runWalletNew, runWalletExport, WALLET_USAGE } = await import("./wallet-new.js");
  if (process.argv[3] === "new") process.exit(await runWalletNew({ argv: process.argv.slice(4) }));
  // `wallet export` prints the stored key for a backup, only when asked for
  // by name, with a warning and a yes; never to a pipe or a file unless --force.
  if (process.argv[3] === "export") process.exit(await runWalletExport({ argv: process.argv.slice(4) }));
  if (process.argv[3] !== undefined) process.stderr.write(`${unknownCommandText(process.argv[3], AGENT402_MCP_VERSION)}\n`);
  process.stderr.write(`${WALLET_USAGE}\n`);
  process.exit(1);
}
// Any other first argument is a typo, not a request to serve: it is named
// with the help hint and the process exits 1, so a mistyped command never
// starts a server that waits on stdin and exits 0. A bare invocation (what an
// MCP host runs) starts the server, as does `--stdio`, which changes nothing.
if (process.argv[2] !== undefined && !COMMAND_NAMES.includes(process.argv[2]) && !FIRST_FLAGS.includes(process.argv[2])) {
  process.stderr.write(`${unknownCommandText(process.argv[2], AGENT402_MCP_VERSION)}\n`);
  process.exit(1);
}

const DEFAULT_URL = "https://agent402.tools";
const SERVICE_URL = serviceUrlSetting();
if (SERVICE_URL && !/^https?:$/.test((() => { try { return new URL(SERVICE_URL.value).protocol; } catch { return ""; } })())) {
  process.stderr.write(`[agent402-mcp] ${SERVICE_URL.name} is not an http or https address (its value is not shown, in case it is a key). Set it to the service's address, or remove it to use ${DEFAULT_URL}.\n`);
  process.exit(1);
}
const BASE = SERVICE_URL?.value || DEFAULT_URL;
if (SERVICE_URL?.conflict) process.stderr.write(`[agent402-mcp] ${SERVICE_URL.conflict}\n`);
// Catalog and seller requests (the 402 and the paid retry included) go through
// a dedicated dispatcher that refuses a TLS chain through a distrusted
// intermediate CA (networks.js).
// Every request names this package in its User-Agent (product token only), so
// the seller can tell which client a call came from. A caller's own
// User-Agent header, when one is set, is kept.
const plainFetch = distrustFetch();
const ownFetch = (input, init = {}) => {
  // The payment wrapper passes a Request and no init: its headers are the base.
  const h = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!h.has("user-agent")) h.set("user-agent", `agent402-mcp/${VERSION}`);
  return plainFetch(input, { ...init, headers: h });
};
// AGENT_KEY when it is set, else the key `npx agent402-mcp setup` stored in
// the OS credential store (./key-store.js). Either is read with or without
// its 0x prefix and surrounding whitespace (./wallet-key.js).
const KEY_DIR = configDir();
const STORED_KEY = String(process.env.AGENT_KEY || "").trim() ? "" : (() => {
  try {
    const k = readStoredKey({ kind: keyStoreKind(), dir: KEY_DIR }) || "";
    // A key file other users could have planted is never read (./key-store.js).
    const problem = k ? null : keyFileProblem(KEY_DIR);
    if (problem) console.error(`[agent402-mcp] the stored wallet-key file was not read: ${problem}.`);
    return k;
  } catch { return ""; }
})();
// Solana secret key: base58 string (Phantom/solana-keygen export) or a JSON
// byte array. Either key alone enables paid calls; with both, the buyer can
// settle on whichever chain the seller offers (EVM accepts are tried first).
const SOLANA_AGENT_KEY = process.env.SOLANA_AGENT_KEY || "";
// The RPC a Solana payment is built from (./solana-rpc.js): an https address
// in AGENT402_SOLANA_RPC_URL, else a public endpoint. Read only with a
// Solana key, and never printed (it can hold a key; SECRET_FORMS below).
const SOLANA_RPC_URL = SOLANA_AGENT_KEY ? solanaRpcUrlOf(process.env) : null;
// The Base RPC read before a sponsored Permit2 permit is signed (./x402-schemes.js
// uptoClientOf). A keyed RPC's URL holds its key, so it is redacted like one.
const BASE_RPC_URL = String(process.env.AGENT402_BASE_RPC_URL || "").trim();
// A prepaid credits key (no wallet), already issued or bought where the
// service sells them (creditsSale() below reads which).
// Sent as Authorization: Bearer on every catalog call; the server debits the
// list price only on a successful (200) call and returns X-Credits-Balance.
// AGENT402_CREDITS_KEY when it is set, else the key `npx agent402-mcp login`
// stored (./key-store.js, the credits slot; a file other users could have
// planted is never read).
const STORED_CREDITS_KEY = (process.env.AGENT402_CREDITS_KEY || "").trim() ? "" : (() => {
  try {
    const k = readStoredKey({ kind: keyStoreKind(), dir: KEY_DIR, slot: CREDITS_SLOT }) || "";
    const problem = k ? null : keyFileProblem(KEY_DIR, { slot: CREDITS_SLOT });
    if (problem) console.error(`[agent402-mcp] the stored credits-key file was not read: ${problem}.`);
    return k;
  } catch { return ""; }
})();
// Read as the service reads one: the quotes and spaces around it and a leading
// "Bearer" are dropped (./settings.js).
const CREDITS_KEY = creditsKeyText(process.env.AGENT402_CREDITS_KEY) || creditsKeyText(STORED_CREDITS_KEY);
// The name a message gives the key: the variable, or the stored key.
const CREDITS_KEY_NAME = STORED_CREDITS_KEY ? "the credits key stored by `npx agent402-mcp login`" : "AGENT402_CREDITS_KEY";
const HAS_CREDITS = /^a402_[A-Za-z0-9_-]{32,64}$/.test(CREDITS_KEY);
// The names other packages give an EVM wallet key are read last: only when
// nothing else here can pay, so a key set for something else never takes the
// place of a credits key, a stored key or a Solana key.
const ALIAS_KEY = String(process.env.AGENT_KEY || "").trim() || STORED_KEY || SOLANA_AGENT_KEY || CREDITS_KEY ? null : walletKeyAlias(process.env);
const AGENT_KEY = String(process.env.AGENT_KEY || "").trim() ? process.env.AGENT_KEY : STORED_KEY || ALIAS_KEY?.value || "";
// The name a key error gives: the variable, or the stored key.
const AGENT_KEY_NAME = STORED_KEY ? "the wallet key stored by `npx agent402-mcp setup` (run it again)" : ALIAS_KEY?.name ?? "AGENT_KEY";
const HAS_WALLET = Boolean(AGENT_KEY || SOLANA_AGENT_KEY);
// Listed with a wallet: a credits key does not pay routes that buy from an
// outside seller (prepaid credits are spent only on Agent402's own services).
const SHOW_ROUTER = HAS_WALLET || process.env.AGENT402_SHOW_ROUTER === "1";
const HIDDEN_WITHOUT_WALLET = new Set(["router.execute", META_MCP_NAMES.list_top_sellers]);
// Prepaid credits are the only way this server can pay.
const CREDITS_ONLY = HAS_CREDITS && !HAS_WALLET;
// The secrets this process holds never leave it in text: every tool result,
// every protocol error and every console line passes through redactSecrets,
// which replaces each configured key (and the spellings a library may print
// it in: without its 0x prefix, in either case, a byte array without spaces)
// with [redacted]. Key parsing also throws fixed messages that name the
// variable only (walletKeyError), since a parser's own message can quote its
// input.
const SECRET_FORMS = (() => {
  const out = new Set();
  for (const raw of [AGENT_KEY, SOLANA_AGENT_KEY, CREDITS_KEY, process.env.AGENT402_CREDITS_KEY, SOLANA_RPC_URL, BASE_RPC_URL, process.env.AGENT402_TEMPO_RPC_URL, ...misplacedValues()]) {
    const v = String(raw || "").trim();
    if (v.length < 8) continue;
    out.add(v);
    // The key as the signer reads it (quotes and 0x prefix dropped).
    const k = raw === AGENT_KEY ? evmKeyOrNull(v) : null;
    if (k) { out.add(k); out.add(k.slice(2)); out.add(k.slice(2).toUpperCase()); }
    const hex = v.replace(/^0x/i, "");
    if (/^[0-9a-f]+$/i.test(hex) && hex.length >= 8) { out.add(hex); out.add(hex.toLowerCase()); out.add(hex.toUpperCase()); }
    if (v.startsWith("[")) out.add(v.replace(/\s+/g, ""));
  }
  return [...out].sort((a, b) => b.length - a.length);
})();
function redactSecrets(text) {
  let t = String(text);
  for (const f of SECRET_FORMS) if (t.includes(f)) t = t.split(f).join("[redacted]");
  return t;
}
/** A copy of a tool result (or any JSON value) with every string redacted. */
function redactDeep(v, depth = 0) {
  if (!SECRET_FORMS.length) return v;
  if (typeof v === "string") return redactSecrets(v);
  if (depth > 64 || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = redactDeep(x, depth + 1);
  return out;
}
/** A handler whose answer, and whose thrown error's message, are redacted. */
const redacted = (handler) => async (req, extra) => {
  try {
    return redactDeep(await handler(req, extra));
  } catch (e) {
    if (SECRET_FORMS.length && e && typeof e.message === "string") {
      try { e.message = redactSecrets(e.message); if (typeof e.stack === "string") e.stack = redactSecrets(e.stack); } catch { /* a frozen error */ throw new Error(redactSecrets(e.message)); }
    }
    throw e;
  }
};
// Every console line, a library's included, is redacted before it is written.
if (SECRET_FORMS.length) {
  for (const m of ["log", "info", "warn", "error", "debug", "trace"]) {
    const orig = console[m].bind(console);
    console[m] = (...a) => orig(redactSecrets(format(...a)));
  }
}
// walletKeyError (./wallet-key.js) is a fixed error for a key that does not
// parse: the variable's name and the expected form, never the parser's
// message (it can quote the value).

// Slow paid routes (async.recommended on their /api/pricing row) are sent with
// Prefer: respond-async and collected from their job link (./async-job.js).
// AGENT402_ASYNC=off waits on the connection instead; =always uses a job on
// every route that runs as one. AGENT402_ASYNC_TIMEOUT_MS bounds the wait.
const ASYNC_MODE = (() => { const v = String(process.env.AGENT402_ASYNC || "auto").trim().toLowerCase(); return v === "off" || v === "false" ? false : v === "always" || v === "true" ? true : "auto"; })();
const ASYNC_TIMEOUT_MS = Number(process.env.AGENT402_ASYNC_TIMEOUT_MS) > 0 ? Number(process.env.AGENT402_ASYNC_TIMEOUT_MS) : DEFAULT_ASYNC_TIMEOUT_MS;
// Version comes from package.json, the serverInfo self-report drifted from
// the published version once (0.11.5 vs 0.12.1) because this was a hardcoded
// string bumped by hand. Reading the manifest makes drift impossible.
// (The desktop bundle keeps package.json one folder up: packageVersion looks there too.)
const VERSION = packageVersion() || AGENT402_MCP_VERSION;

// Spend controls, enforced on the payment that is signed (see getPayFetch), so
// a confused or runaway model cannot drain the wallet it was handed. The
// per-call ceiling is on by default at $5, which covers every fixed price in
// the Agent402 catalog (mcp/test.js and scripts/test-package-cap-defaults.js
// check it still does); `0` or `off` turns it off. The session budget is
// opt-in: unset, empty or `off` is no session cap. A value that does not read
// as a USD amount (text, a negative number, for the per-call ceiling an empty
// string) keeps the default and is named on stderr, so a typo never removes
// the per-call ceiling. A call a cap refuses names the setting to raise.
const DEFAULT_MAX_PER_CALL_USD = 5;
const DEFAULT_BUDGET_USD = Infinity;
// Each cap keeps where its value came from (the environment variable, or the
// package default), which server.describe and payment.info report.
const capFromEnv = (name, def, { zeroIsOff = false } = {}) => {
  const fromDefault = (why = "") => ({ usd: def, source: `package default${why}`, setting: name });
  if (!Object.prototype.hasOwnProperty.call(process.env, name)) return fromDefault();
  const raw = String(process.env[name]).trim().toLowerCase();
  if (raw === "" && !zeroIsOff) return fromDefault(` (${name} is set but empty)`);
  const fromEnv = (usd) => ({ usd, source: `environment variable ${name}`, setting: name });
  if (raw === "off") return fromEnv(Infinity);
  const n = raw === "" || /^[+-]?0[xbo]/.test(raw) ? NaN : Number(raw); // "0x...": a key, not an amount
  if (Number.isFinite(n) && n >= 0) return fromEnv(n === 0 && zeroIsOff ? Infinity : n);
  console.error(`[agent402-mcp] ${name} is not a USD amount${zeroIsOff ? ", 0" : ""} or "off"; keeping the default (${def === Infinity ? "no cap" : `$${def} per call`})`);
  return fromDefault(` (${name} is set but is not a USD amount)`);
};
// The per-call cap has a second accepted name; with both set the lower applies.
const MAX_PER_CALL_CAP = (() => {
  const set = ["AGENT402_MAX_PER_CALL", "AGENT402_MAX_PER_CALL_USD"].filter((n) => Object.prototype.hasOwnProperty.call(process.env, n));
  return (set.length ? set : ["AGENT402_MAX_PER_CALL"]).map((n) => capFromEnv(n, DEFAULT_MAX_PER_CALL_USD, { zeroIsOff: true })).reduce((a, b) => (b.usd < a.usd ? b : a));
})();
const BUDGET_CAP = capFromEnv("AGENT402_BUDGET", DEFAULT_BUDGET_USD);
const MAX_PER_CALL = MAX_PER_CALL_CAP.usd;
const BUDGET = BUDGET_CAP.usd;
/** Each cap's value and where it came from, for server.describe and payment.info. */
function capsReport() {
  const one = (c) => ({ usd: c.usd === Infinity ? "unlimited" : c.usd, source: c.source, setting: c.setting });
  const ledgerCap = (usd, setting) => (Number.isFinite(usd) ? { [setting === "AGENT402_MAX_USD_PER_DAY" ? "daily" : "monthly"]: { usd, source: `environment variable ${setting}`, setting } } : {});
  return { maxPerCall: one(MAX_PER_CALL_CAP), sessionBudget: one(BUDGET_CAP), ...ledgerCap(LEDGER.dayCap, "AGENT402_MAX_USD_PER_DAY"), ...ledgerCap(LEDGER.monthCap, "AGENT402_MAX_USD_PER_MONTH") };
}
let spentUsd = 0;
// Daily and monthly caps that hold across restarts (./spend-ledger.js): what
// this process confirms as spent is also written to the ledger file while
// either cap is set.
const LEDGER = ledgerFromEnv({ dir: KEY_DIR, warn: (m) => console.error(`[agent402-mcp] ${m}`) });
/** What the daily and monthly caps still allow; 0 when the ledger cannot be read. */
const ledgerLeft = () => { try { return LEDGER.leftUsd(); } catch { return 0; } };
/** Count confirmed spend in this session and in the ledger. */
function addSpent(usd) {
  spentUsd += usd;
  try { LEDGER.record(usd); } catch (e) { console.error(`[agent402-mcp] could not write the spend ledger: ${e.message}`); }
}
// Signed payments that were sent without a confirmed answer (an error status,
// a dropped connection, a redirect, a job still running). The seller holds a
// signed authorization it may still redeem, so the amount counts against the
// session budget for the rest of the session, beside what was spent.
// The default host (DEFAULT_URL, matched by exact origin) settles a payment
// only on an answer below 400, so a sent payment it answered with an error
// status can be redeemed only until its authorization expires: that hold ends
// at the signed validBefore plus HOLD_SLACK_MS, or OWN_HOST_BLIND_HOLD_MS after
// the answer when the payload names no readable expiry.
const HOLD_SLACK_MS = 10 * 60 * 1000;
const OWN_HOST_BLIND_HOLD_MS = 15 * 60 * 1000;
const DEFAULT_ORIGIN = new URL(DEFAULT_URL).origin;
const holds = []; // [{ usd, until }], until Infinity = the rest of the session
// Each hold, and each payment sent and still waiting for its answer, is also
// kept in the spend file (./held-payments.js), so a restart before its
// authorization expires holds it again: the rows a stopped server left are
// taken over here at start. Every other unexpired row (another server's,
// running or stopped since) is counted against the shared caps by id
// (HELD.othersUsd), so a server that stops after this one started leaves
// nothing uncounted.
const HELD = createHeldPayments({ file: joinPath(KEY_DIR, "spend.json"), warn: (m) => console.error(`[agent402-mcp] ${m}`) });
const holdPayment = (usd, until = Infinity) => { const h = { usd, until }; holds.push(h); h.id = HELD.add(usd, until); return h; };
/** Let a hold go: its payment's outcome is booked. */
const dropHold = (h) => { const i = holds.indexOf(h); if (i < 0) return; holds.splice(i, 1); HELD.remove(h.id); };
// Payments sent whose answer never arrived, by the call they paid for: the
// same call made again sends the same payment again, so it is answered from
// the run it paid for and never paid for twice. The service keeps an answer
// for ten minutes under the payment (or the credits key's Idempotency-Key)
// that bought it. Kept on disk too (./unread.js), so a restart sends the same.
const UNREAD = createUnread({ file: joinPath(KEY_DIR, "unread.json"), secret: [AGENT_KEY, SOLANA_AGENT_KEY, CREDITS_KEY].map((k) => k || "").join("\n"), base: BASE, warn: (m) => console.error(`[agent402-mcp] ${m}`),
  // Counted by the copy that read the answer, which let its hold go in the file too.
  ended: (row) => { const h = holds.find((x) => x.id === row.held); if (h && !HELD.has(h.id)) dropHold(h); } });
/** What a call is told whose payment left and whose answer did not arrive, or
 *  (`answered`) came as a failure that does not say how the payment ended. */
const repeatNote = (row, { answered = false } = {}) => {
  const until = new Date(row.until).toISOString();
  return row.payload
    ? ` A payment of $${row.usd} was sent ${answered ? "with this request and its outcome is unknown" : "and its answer did not arrive, so whether it was taken is not known"}; the amount stays held against AGENT402_BUDGET. Repeating the same call is safe until ${until}, or until a repeat has brought its answer: it sends the same payment, never a second one, and an answer already paid for is returned if it was kept.`
    : ` The credits key was sent ${answered ? "with this request and its outcome is unknown" : `and the answer did not arrive, so whether $${row.usd} was charged is not known`}; $${row.usd} stays held against AGENT402_BUDGET. Repeating the same call is safe until ${until}, or until a repeat has brought its answer: it is charged once at most, and an answer already paid for is returned if it was kept.`;
};
// A connection that broke before or while the answer came, or an answer that
// came short: the one failure the same request is sent again for at once.
const BROKEN = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_RES_CONTENT_LENGTH_MISMATCH", "ANSWER_CUT"]);
const connectionBroke = (e) => { for (let i = 0, x = e; i < 5 && x; i++, x = x.cause) if (BROKEN.has(x.code)) return true; return false; };
/** `r` read to its last byte, or a throw.
 *  `strict`: a JSON answer that does not parse is one that came short. */
async function readWhole(r, { strict = false } = {}) {
  try {
    const whole = await wholeAnswer(r);
    if (strict && whole.ok && whole !== r && /^application\/(?:[\w.-]+\+)?json\b/i.test(whole.headers.get("content-type") || "")) {
      try { await jsonOf(whole.clone()); } catch { throw Object.assign(new Error("the answer was cut off"), { code: "ANSWER_CUT" }); }
    }
    return whole;
  } catch (e) { throw e instanceof Error ? e : new Error(String(e)); }
}
// Whose word that a call was not charged lets a signed amount go: the hosted
// service, or one on this computer (the hosts whose receipt keys are read).
// Another host could still redeem what it was sent, whatever it answers.
const TRUSTED_BASE = receiptKeysTrusted(BASE);
for (const h of HELD.adopt()) holds.push({ id: h.id, usd: h.usd, until: h.until });
UNREAD.sweep();
/** A payment is out for the running call: one whose caller goes away is marked
 *  lost at once, so any server repeats it, also while this one still waits. */
const watchCaller = (row) => { if (row) whenCallerGone(() => { if (!row.closed) UNREAD.lost(row); }); return row; };
/** The end of a row whose amount is counted (or still held, `counted` false): gone once the reply was written,
 *  kept for the same call when it never reached the caller. */
const endWithReply = (row, { counted = true } = {}) => { if (row) whenReplied((ok) => { if (ok) UNREAD.done(row); else if (counted) UNREAD.undelivered(row); else if (!row.closed) UNREAD.lost(row); }); };
const canceledResult = () => ({ content: [{ type: "text", text: "This call was canceled before anything was paid." }], isError: true });
const heldNow = () => { const now = Date.now(); let t = 0; for (const h of holds) if (h.until > now) t += h.usd; return t; };
/** When a sent payload can no longer settle plus the clock slack: an EIP-3009
 *  validBefore or a Permit2 deadline, in seconds, never later than
 *  MAX_VALIDITY_SECONDS from now (the signing guard refuses to send a payload
 *  valid for longer); null when none is readable. */
function signedValidUntilMs(paymentPayload, nowMs = Date.now()) {
  const v = signedExpirySeconds(paymentPayload);
  if (v == null || !Number.isFinite(v)) return null;
  return Math.min(v * 1000, nowMs + MAX_VALIDITY_SECONDS * 1000) + HOLD_SLACK_MS;
}
// Wallet calls in flight, each holding what it may sign until it settles or
// fails, so concurrent calls cannot each pass against the same budget. The
// signing guard reads the one being signed from signCtx.
const pendingSpend = new Set();
const signCtx = new AsyncLocalStorage();
const pendingUsd = (except = null) => { let t = 0; for (const e of pendingSpend) if (e !== except) t += e.usd; return t; };
// The EVM wallet's address, read once at start: the sessions file's rows a
// stopped server left for this wallet count against the daily caps below
// until a server takes them over (./mpp-session-pay.js otherServersHeld).
let SESSION_PAYER = null;
if (AGENT_KEY) import("viem/accounts").then(({ privateKeyToAccount }) => { try { SESSION_PAYER = evmAccount(privateKeyToAccount).address; } catch { SESSION_PAYER = null; } }).catch(() => {});
/** What other servers on this computer hold in open session channels (their
 *  own host's included) and in held-payment rows: held against the daily and monthly caps, which they
 *  share through the ledger file; the session budget is this process's own. */
const otherServersHeldUsd = () => { let t = 0; try { for (const h of otherServersHeld({ dir: KEY_DIR, includeOwn: true, payer: () => SESSION_PAYER })) t += h.usd; t += HELD.othersUsd(); } catch { t = 0; } return t; };
/** The most the payment being signed may ask for: the per-call cap and what is
 *  left of the session budget after every other call in flight. */
// The spend file never drops an unexpired held row, so at ROWS_MAX of them
// (./held-payments.js full) every new payment is refused before it is signed,
// on every rail, until rows expire: a row that could not be kept would no
// longer count against the caps.
let heldFullWarned = false;
const heldFull = () => {
  if (!HELD.full()) return false;
  if (!heldFullWarned) { heldFullWarned = true; console.error(`[agent402-mcp] ${heldFullNote()}`); }
  return true;
};
const HELD_FULL_TEXT = `the spend file (${joinPath(KEY_DIR, "spend.json")}) holds the most payments with no booked outcome it keeps, or cannot be read, so no new payment is sent until they expire (at most a day) or the file is fixed`;
// A spend file that went missing after it existed says how to start again.
const heldFullNote = () => HELD.goneProblem() || HELD_FULL_TEXT;
const capNote = () => (heldFull() ? ` Refused because ${heldFullNote()}.` : "");
function signAllowance() {
  if (heldFull()) return 0;
  const own = signCtx.getStore() || null;
  const others = heldNow() + pendingUsd(own);
  // A second payment for one call (the sponsored permit retry) shares the
  // per-call cap with the first, refused one (perCallUsedUsd).
  const perCall = MAX_PER_CALL - (Number(own?.perCallUsedUsd) || 0);
  // Rounded to a billionth of a dollar, so float residue (0.03 - 0.02 reads
  // 0.00999...) never refuses a payment the budget holds exactly.
  const left = (v) => (Number.isFinite(v) ? Number(v.toFixed(9)) : v);
  const dayLeft = ledgerLeft();
  const shared = Number.isFinite(dayLeft) ? otherServersHeldUsd() : 0;
  return Math.max(0, Math.min(left(perCall), left(BUDGET - spentUsd - others), left(dayLeft - others - shared)));
}

// Outside sellers: pay.fetch (./pay-any.js) pays any x402 seller from this
// computer's own wallet, under its own caps (./outside-caps.js). Agent402's
// own services keep the caps above and are never held to the outside ones.
const OUTSIDE_CAPS = outsideCapsFromEnv({ dir: KEY_DIR, warn: (m) => console.error(`[agent402-mcp] ${m}`), payer: () => SESSION_PAYER, heldRows: () => HELD.othersOutside() });
// The own host's published receipt keys, read only when that host is the
// default one or on this computer (./x402-schemes.js receiptKeysLoader).
const OWN_RECEIPT_KEYS = receiptKeysLoader({ base: BASE, fetchImpl: ownFetch });
const PAY_ANY = createPayAny({
  base: BASE,
  ownReceiptKeys: OWN_RECEIPT_KEYS,
  version: VERSION,
  fetchImpl: plainFetch,
  checkFetch: ownFetch,
  dir: KEY_DIR,
  env: process.env,
  caps: OUTSIDE_CAPS,
  wallets: { evm: Boolean(AGENT_KEY), solana: Boolean(SOLANA_AGENT_KEY) },
  registerSchemes: async (client) => {
    if (AGENT_KEY) {
      const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
      const { privateKeyToAccount } = await import("viem/accounts");
      registerExactEvmScheme(client, { signer: evmAccount(privateKeyToAccount) });
      await registerUpto(client, privateKeyToAccount);
    }
    if (SOLANA_AGENT_KEY) {
      await registerSolanaExact(client, await solanaSigner(), { rpcUrl: SOLANA_RPC_URL });
    }
  },
  // A Tempo (MPP) charge is paid from the same EVM key (./mpp-pay.js).
  tempoCredential: AGENT_KEY ? async (challenge, bound) => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { tempoCredentialFactory } = await import("./mpp-pay.js");
    return (await tempoCredentialFactory(evmAccount(privateKeyToAccount)))(challenge, bound);
  } : null,
  // Which Tempo token the wallet holds, read only when a seller offers one
  // price in more than one of them (a free balance read on the Tempo RPC).
  tempoBalances: AGENT_KEY ? async (tokens) => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { tempoBalanceReader } = await import("./mpp-pay.js");
    return tempoBalanceReader(evmAccount(privateKeyToAccount).address, { rpcUrl: String(process.env.AGENT402_TEMPO_RPC_URL || "").trim() || null })(tokens);
  } : null,
  // What the wallets hold in the coins of an x402 offer, read only when it can
  // be paid in more than one (./wallet-balance.js), from the RPCs a payment
  // is already built with: Base and Solana. Any other network is unknown.
  coinBalances: createCoinReader({
    wallets: () => walletAddresses(),
    rpc: (caip) => (caip === BASE_CAIP2 ? BASE_RPC_URL || DEFAULT_BASE_RPC_URL : caip === SOLANA_CAIP2 ? SOLANA_RPC_URL : null),
    fetchImpl: (...a) => globalThis.fetch(...a),
  }),
  // What a payment's wallet holds, for a quote and for a refusal for funds:
  // USDC on Base and Solana, where a balance is read at all (BALANCES).
  walletView: async (caip, asset, usd, { read = false } = {}) => {
    const w = await walletAddresses();
    const network = caip === BASE_CAIP2 ? "base" : caip === SOLANA_CAIP2 ? "solana" : "";
    const address = caip.startsWith("solana:") ? w.solana : w.evm;
    if (!network || !address || knownAsset(caip, asset)?.symbol !== "USDC") return { address, usd: null };
    if (read) return { address, usd: (await BALANCES.read()).find((r) => r.network === network)?.usd ?? null };
    return { address, usd: await BALANCES.known(network, address, usd) };
  },
  warn: (line) => log(line),
  // A card charge only through the user's own Link session, only when turned on (./link-pay.js).
  link: linkPayEnabled(process.env) ? createLinkPayer({ env: process.env }) : null,
  walletSigner: (caip) => localWalletSigner(caip),
  generalAllowance: () => signAllowance(),
  // A pay.fetch payment is checked and entered in pendingSpend in one step
  // (no await between), like catalog.call's, so parallel calls of either kind
  // count it; pay-any releases it once the outcome is booked or refused.
  reserveGeneral: (usd) => {
    const allowance = signAllowance();
    if (!(usd <= allowance + 1e-9)) return { allowance, release: null };
    const entry = { usd };
    pendingSpend.add(entry);
    // shrink(): a session call served from a held deposit leaves the hold as
    // it is booked spent (onSpent), so the two never count it twice.
    return { allowance, release: () => { pendingSpend.delete(entry); }, shrink: (by) => { entry.usd = Math.max(0, Number((entry.usd - by).toFixed(9))); } };
  },
  // A session deposit a stopped server left in an open channel (the sessions
  // file, ./mpp-session-pay.js): held again on start, without a check.
  restoreGeneral: (usd) => {
    const entry = { usd };
    pendingSpend.add(entry);
    return { release: () => { pendingSpend.delete(entry); }, shrink: (by) => { entry.usd = Math.max(0, Number((entry.usd - by).toFixed(9))); } };
  },
  // The per-call cap a session voucher is held to (its deposit is already
  // held against the budget and the daily caps).
  perCallCap: () => MAX_PER_CALL,
  // MPP sessions (./mpp-session-pay.js): the same EVM key, the Tempo RPC an
  // opening transaction is built against, and how a session offer is used.
  sessions: AGENT_KEY ? {
    account: async () => { const { privateKeyToAccount } = await import("viem/accounts"); return evmAccount(privateKeyToAccount); },
    rpcUrl: String(process.env.AGENT402_TEMPO_RPC_URL || "").trim() || null,
  } : null,
  capNote,
  onSpent: (usd) => addSpent(usd),
  onHeld: (usd, untilMs) => holdPayment(usd, untilMs ? untilMs + HOLD_SLACK_MS : Infinity),
  // A pay.fetch payment about to leave this process is kept in the spend file
  // until its outcome is booked (onSpent or onHeld), so a restart in between
  // holds it again; the returned function removes it.
  onSent: (usd, untilMs, meta) => { const id = HELD.add(usd, untilMs ? untilMs + HOLD_SLACK_MS : Infinity, { outside: meta?.seller ? sellerKeys(meta.seller) : null }); return () => HELD.remove(id); },
});

const DEFAULT_CURATED = [
  // Flagship demand set, keep aligned with src/mcp-flagship.js FLAGSHIP_SLUGS.
  // The long tail stays behind catalog.search/catalog.call.
  "pdf-to-markdown", "us-macro-series", "weather-current", "render",
  "stock-quote", "transcribe", "memory-read", "memory-write",
  // Present only on hosts running the decide service; skipped elsewhere.
  "decide", "decide-execute",
];

// stdout is the MCP protocol channel, all logging goes to stderr.
const log = (...a) => console.error("[agent402-mcp]", ...a);

// ---------------------------------------------------------------------------
// Catalog: built from the service's own machine-readable surfaces.
const catalog = new Map(); // slug -> { slug, method, path, price, description, category, computePayable, inputSchema }
// Skill packs, curated multi-tool workflows, fetched at startup from the
// hosted service so the npm package picks up new packs without a republish.
// Empty if the discovery fetch fails (older services or transient errors);
// prompts/list will just return an empty array in that case.
let skillPacks = [];

// Each surface retries a shed 503 (./discovery.js). A failed pricing or
// openapi read throws, so the catalog is never built from an error body; the
// skill packs are optional and read as empty.
async function loadCatalog() {
  const [pricing, openapi, packs] = await Promise.all([
    getDiscoveryJson("catalog load", `${BASE}/api/pricing`),
    getDiscoveryJson("catalog load", `${BASE}/openapi.json`),
    getDiscoveryJson("skill packs", `${BASE}/api/skill-packs.json`).catch(() => ({ packs: [] })),
  ]);
  if (!Array.isArray(pricing?.endpoints)) throw new Error(`catalog load failed: ${BASE}/api/pricing carried no endpoints list`);
  skillPacks = Array.isArray(packs?.packs) ? packs.packs : [];
  // The pre-payment required-field check runs only against a document that
  // publishes every accepted other name (./required-fields.js).
  const checkRequired = requiredCheckOf(openapi);
  for (const e of pricing.endpoints) {
    const slug = e.slug ?? e.docs?.split("/tools/").pop();
    if (!slug) continue;
    const op = openapi.paths?.[e.path]?.[e.method.toLowerCase()];
    const inputSchema = inputSchemaOf(e.method, op);
    catalog.set(slug, {
      slug,
      // The catalog's own name for the tool: its listed title.
      name: typeof e.name === "string" ? e.name : "",
      method: e.method,
      path: e.path,
      price: e.price,
      description: ownAddressListed(slug) ? `${e.description} ${OWN_ADDRESS_NOTE}` : e.description,
      category: e.category,
      computePayable: !!e.computePayable,
      // Whether a credits key pays it, where the service says so per tool.
      ...(typeof e.creditsPay === "boolean" ? { creditsPay: e.creditsPay } : {}),
      // What an unmarked row still says about it (walletOnlyTool).
      ...(e.identityBound === true || (Array.isArray(e.paymentMethods) && !e.paymentMethods.includes("credits")) ? { walletBound: true } : {}),
      quoted: e.quoted === true || Boolean(e.pricedByModel), // priced from each request
      // A route quoted per request publishes its range; listings print its floor as "from".
      quoteRange: e.quoted === true && e.quoteRange && typeof e.quoteRange === "object" ? { minUsd: Number(e.quoteRange.minUsd), maxUsd: Number(e.quoteRange.maxUsd) } : null,
      async: e.async && typeof e.async === "object" ? e.async : null,
      inputSchema,
      // The other names the service fills a required field from (./required-fields.js).
      inputAliases: inputAliasesOf(op),
      checkRequired,
      // The largest JSON body the route reads (x-agent402-max-body-bytes), or
      // null when the server publishes none: a local file read into a field
      // is refused before payment when the body would pass it (./local-files.js).
      maxBodyBytes: Number.isInteger(op?.["x-agent402-max-body-bytes"]) && op["x-agent402-max-body-bytes"] > 0 ? op["x-agent402-max-body-bytes"] : null,
    });
  }
  return pricing;
}

// ---------------------------------------------------------------------------
// Payment: USDC via x402 when a key is configured, else proof-of-work.
let payFetchPromise;
function getPayFetch() {
  payFetchPromise ??= (async () => {
    const { x402Client } = await import("@x402/core/client");
    const { wrapFetchWithPayment } = await import("@x402/fetch");
    const client = new x402Client();
    // This package's guard (./known-assets.js) holds every signature to
    // AGENT402_MAX_PER_CALL and what is left of AGENT402_BUDGET, priced from
    // known assets only. It replaces the library's default control, which
    // allows only that library's default assets (so no USDG on Robinhood
    // Chain) under a fixed $1 cap.
    client.setSpendControls?.(false);
    // AGENT402_NETWORKS allows none of a 402's networks (withNetworkPreference below).
    client.onNetworkExcluded = (offered) => { const e = signCtx.getStore(); if (e) e.excluded = offered; };
    guardSigning(client, {
      allowance: signAllowance,
      onSign: (usd) => { const e = signCtx.getStore(); if (e) { e.usd = usd; e.signed = true; } },
      onRefuse: (detail) => { const e = signCtx.getStore(); if (e) e.refusal = detail; },
    });
    // Registered after the guard's check of the signed amount, so it runs only
    // for a payload about to be sent: from here the payment is outstanding.
    // The payload is kept, so a payment the seller took before a run that
    // failed can be sent once more as it was (never signed again).
    client.onAfterPaymentCreation(async ({ paymentPayload } = {}) => { const e = signCtx.getStore(); if (e && e.signed) { e.sent = true; e.until = signedValidUntilMs(paymentPayload); e.payload = paymentPayload || null; if (!e.heldRow) e.heldRow = HELD.add(e.usd, e.until ?? Infinity); if (e.payload && e.openKey) { UNREAD.done(e.unread); e.unread = watchCaller(UNREAD.sent(e.openKey, { payload: e.payload, idem: e.idem, usd: e.usd, held: e.heldRow })); } } });
    if (AGENT_KEY) {
      const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
      const { privateKeyToAccount } = await import("viem/accounts");
      registerExactEvmScheme(client, { signer: evmAccount(privateKeyToAccount) });
      await registerUpto(client, privateKeyToAccount);
    }
    if (SOLANA_AGENT_KEY) {
      await registerSolanaExact(client, await solanaSigner(), { rpcUrl: SOLANA_RPC_URL });
    }
    // The payment is the cheapest option offered. With a wallet key for both
    // Base and Solana, one a fresh balance read shows as short is set aside
    // (./wallet-balance.js).
    withCoveredNetwork(client, {
      wallets: WALLETS,
      read: COIN_BALANCES,
      canRead: (caip) => Boolean(balanceRpcOf(caip === BASE_CAIP2 ? "base" : caip === SOLANA_CAIP2 ? "solana" : "")),
      prefs: parseNetworkPrefs(process.env.AGENT402_NETWORKS),
      allowance: signAllowance,
      onShort: (rows) => { const e = signCtx.getStore(); if (e) e.short = rows; },
      onCovers: (option) => { const e = signCtx.getStore(); if (e) e.covers = option; },
    });
    // A 402 that offers no scheme this wallet signs is answered in words
    // (./x402-schemes.js): the schemes offered, the ones signed here, and
    // whether a newer agent402-mcp may sign one. Checked before the library
    // selects, so nothing is signed and nothing reads as a wallet problem.
    const create = client.createPaymentPayload.bind(client);
    client.createPaymentPayload = async (paymentRequired) => {
      const why = unpayableSchemes(paymentRequired?.accepts, WALLETS, { version: AGENT402_MCP_VERSION });
      if (why) { const e = signCtx.getStore(); if (e) e.unpayable = why; throw new Error(why.text); }
      // An error that quotes the offer's own text is not repeated as ours.
      try { return await create(paymentRequired); } catch (e) { if (e instanceof Error) e.message = withoutSellerText(e, paymentRequired); throw e; }
    };
    // AGENT402_NETWORKS limits which chains this buyer pays on; its order breaks price ties.
    withNetworkPreference(client, parseNetworkPrefs(process.env.AGENT402_NETWORKS));
    return wrapFetchWithPayment(ownFetch, client);
  })();
  return payFetchPromise;
}

// The wallets set on this server, for the scheme check (./x402-schemes.js).
const WALLETS = { evm: Boolean(AGENT_KEY), solana: Boolean(SOLANA_AGENT_KEY) };
/** Register the x402 upto scheme for every EVM network on `client`, from
 *  AGENT_KEY, with exact taken first when a 402 offers both
 *  (./x402-schemes.js exactBeforeUpto). The signing guard prices an upto
 *  accept by its amount, the ceiling, so every cap holds against the most the
 *  call may cost. */
// The upto client registered last (the same wallet and RPC on every client):
// its awaitFreshPermitRead serves the one retry of a refused sponsored permit.
let uptoClient = null;
/** Whether an answer refuses an upto payment for the Permit2 allowance
 *  (permit2_allowance_required, on a 402 or the 412 x402 core answers), read
 *  from its body and its PAYMENT-REQUIRED header. */
async function permit2Refused(res) {
  if (res.status !== 402 && res.status !== 412) return false;
  if (permit2ApprovalMissing(await bodyTextOf(res.clone()).catch(() => ""))) return true;
  const h = res.headers.get("payment-required");
  if (!h || h.length > 65536) return false;
  try { return permit2ApprovalMissing(Buffer.from(h, "base64").toString("utf8")); } catch { return false; }
}
async function registerUpto(client, privateKeyToAccount) {
  const { UptoEvmScheme } = await import("@x402/evm/upto/client");
  // A catalog call that signs a sponsored permit keeps the wallet's sponsored
  // turn until the call ends (the finally in the paid call releases it), so
  // parallel calls from this wallet queue instead of being refused one at a
  // time by the server; with no call to follow, the turn is released at once.
  const hold = (release) => { const e = signCtx.getStore(); if (!e) return false; e.releaseSponsored = release; return true; };
  uptoClient = uptoClientOf(UptoEvmScheme, evmAccount(privateKeyToAccount), { rpcUrl: BASE_RPC_URL || DEFAULT_BASE_RPC_URL, customRpc: Boolean(BASE_RPC_URL), hold });
  client.register("eip155:*", uptoClient);
  client.registerPolicy(exactBeforeUpto);
}

// The EVM wallet AGENT_KEY pays from, named on every paid call in the
// X-Agent402-Wallet header with a fresh proof that this key holds it
// (X-Agent402-Wallet-Proof: unix seconds and the key's EIP-191 signature over
// the server's host name, the route, the wallet and those seconds), so a
// server that prices a returning wallet lower can quote it on that call. The
// signed retry resends both. Null without an EVM key or when the key is
// malformed (the paid path reports that itself); never sent on a free call.
let walletHintPromise = null;
function walletHint() {
  walletHintPromise ??= (async () => {
    if (!AGENT_KEY) return null;
    try { const { privateKeyToAccount } = await import("viem/accounts"); return evmAccount(privateKeyToAccount); } catch { return null; }
  })();
  return walletHintPromise;
}
/** The text the wallet signs for one host and route at `time` (unix seconds). */
function walletProofMessage({ host, route, wallet, time }) {
  return `Agent402 returning-wallet price\nhost: ${String(host).toLowerCase()}\nroute: ${route}\nwallet: ${String(wallet).toLowerCase()}\ntime: ${time}`;
}
/** The headers a paid call to `tool` adds for its wallet hint and proof ({} when there is none). */
async function walletHintHeaders(tool) {
  const account = await walletHint();
  if (!account) return {};
  try {
    const time = String(Math.floor(Date.now() / 1000));
    const route = `${String(tool.method || "POST").toUpperCase()} ${tool.path}`;
    const signature = await account.signMessage({ message: walletProofMessage({ host: new URL(BASE).hostname, route, wallet: account.address, time }) });
    return { "X-Agent402-Wallet": account.address, "X-Agent402-Wallet-Proof": `${time}.${signature}` };
  } catch { return {}; }
}

// The network this buyer pays on, named on every paid call in the
// X-Agent402-Network header (./networks.js networkHintOf: the first
// AGENT402_NETWORKS entry, else Solana when that is the only wallet), so a
// server that tailors its 402 leads with that network's accepts. A preference
// only; never sent on a free call.
function networkHintHeaders() {
  const v = networkHintOf(process.env.AGENT402_NETWORKS, { evm: Boolean(AGENT_KEY), solana: Boolean(SOLANA_AGENT_KEY) });
  return v ? { [NETWORK_HINT_HEADER]: v } : {};
}

/** The viem account for AGENT_KEY, or walletKeyError. */
function evmAccount(privateKeyToAccount) {
  const key = normalizeEvmKey(AGENT_KEY, AGENT_KEY_NAME);
  try { return privateKeyToAccount(key); } catch { throw walletKeyError(AGENT_KEY_NAME); }
}

// @solana/kit KeyPairSigner from SOLANA_AGENT_KEY, base58 64-byte secret key
// (Phantom / solana-keygen export) or a JSON byte array ([12,34,…]).
let solanaSignerPromise;
function solanaSigner() {
  solanaSignerPromise ??= (async () => {
    const { createKeyPairSignerFromBytes, getBase58Encoder } = await import("@solana/kit");
    const raw = SOLANA_AGENT_KEY.trim();
    try {
      const bytes = raw.startsWith("[")
        ? Uint8Array.from(JSON.parse(raw))
        : new Uint8Array(getBase58Encoder().encode(raw));
      return await createKeyPairSignerFromBytes(bytes);
    } catch {
      throw walletKeyError("SOLANA_AGENT_KEY", "a base58 or JSON byte-array 64-byte Solana secret key");
    }
  })();
  return solanaSignerPromise;
}

// Whether a tool proof-of-work can pay (the pure-CPU free tier) is paid that
// way first. AGENT402_PREFER_POW says so either way (./settings.js); unset, it
// is on when credits are the only way this server pays, and off with a wallet.
const POW_SETTING = powSetting(process.env);
const PREFER_POW = POW_SETTING ?? CREDITS_ONLY;
// What the wallets hold (./wallet-balance.js): USDC on Base for the EVM
// wallet, USDC on Solana for the Solana wallet. Read only where the answer
// means something: against the hosted service (whose networks are known), or
// on any server through an RPC the user named (AGENT402_BASE_RPC_URL,
// AGENT402_SOLANA_RPC_URL). On another server with neither, a balance is
// "not read", and no decision is made from it.
const ON_DEFAULT_HOST = (() => { try { return new URL(BASE).origin === DEFAULT_ORIGIN; } catch { return false; } })();
const SOLANA_RPC_SET = Boolean(SOLANA_RPC_URL && SOLANA_RPC_URL !== PUBLIC_SOLANA_RPC_URL);
let walletAddressesPromise;
/** The addresses of the wallets set here: { evm, solana }, null for one that is not set or whose key does not parse. */
function walletAddresses() {
  walletAddressesPromise ??= (async () => {
    let evm = null, solana = null;
    if (AGENT_KEY) { try { const { privateKeyToAccount } = await import("viem/accounts"); evm = evmAccount(privateKeyToAccount).address; } catch { evm = null; } }
    if (SOLANA_AGENT_KEY) { try { solana = (await solanaSigner()).address; } catch { solana = null; } }
    return { evm, solana };
  })();
  return walletAddressesPromise;
}
const balanceRpcOf = (network) => (network === "base" ? (BASE_RPC_URL || (ON_DEFAULT_HOST ? DEFAULT_BASE_RPC_URL : null)) : network === "solana" ? (SOLANA_RPC_SET || ON_DEFAULT_HOST ? SOLANA_RPC_URL : null) : null);
const BALANCES = createBalanceReader({
  wallets: walletAddresses,
  rpc: balanceRpcOf,
  fetchImpl: (...a) => globalThis.fetch(...a),
});
// The same networks, read for one payment (withCoveredNetwork in getPayFetch).
const COIN_BALANCES = createCoinReader({
  wallets: walletAddresses,
  rpc: (caip) => balanceRpcOf(caip === BASE_CAIP2 ? "base" : caip === SOLANA_CAIP2 ? "solana" : ""),
  fetchImpl: (...a) => globalThis.fetch(...a),
});
// A balance decides how a call is paid only while the wallet pays on the
// networks read here: AGENT402_NETWORKS unset, or naming Base and Solana only.
const BALANCE_DECIDES = parseNetworkPrefs(process.env.AGENT402_NETWORKS).every((id) => id === BASE_CAIP2 || id === SOLANA_CAIP2);
/** "USDC on Base: $0.00; USDC on Solana: $1.20" for the rows read. */
const balancesText = (rows) => rows.map(balanceLine).join("; ");
/** A tool's list price in USD. */
const listUsdOf = (tool) => parseFloat(String(tool.price).replace(/[^0-9.]/g, "")) || 0;

/**
 * Whether a call to a proof-of-work-eligible tool is paid with proof-of-work
 * although a wallet or a credits key is set, and why: { why, rows? } or null.
 *   "setting"  AGENT402_PREFER_POW is on
 *   "credits"  a credits key is the only way to pay here, and free tools run free
 *   "key"      no wallet key set here parses, so nothing could be signed
 *   "short"    every wallet network was read and holds less than the price
 * An unknown balance decides nothing: the call is paid from the wallet as
 * before, and a seller's refusal for funds then runs it free (sendCall).
 */
async function freeInstead(tool, priceUsd) {
  if (!tool.computePayable || (!HAS_WALLET && !HAS_CREDITS)) return null;
  if (PREFER_POW) return { why: POW_SETTING ? "setting" : "credits" };
  if (!HAS_WALLET) return null;
  const w = await walletAddresses();
  if (!w.evm && !w.solana) return { why: "key" };
  if (!BALANCE_DECIDES) return null;
  const rows = await BALANCES.read();
  return knownShort(rows, priceUsd) ? { why: "short", rows } : null;
}
/** The line a result paid with proof-of-work in place of money carries. */
function freeInsteadText(tool, pow) {
  const price = callPriceLabel(tool);
  if (pow.why === "setting") return `Paid with proof-of-work, not money: AGENT402_PREFER_POW is on and "${tool.slug}" is a free-tier tool. Nothing was signed or charged.`;
  if (pow.why === "credits") return `Free: "${tool.slug}" is a free-tier tool, so it ran through proof-of-work and no credits were used.`;
  if (pow.why === "key") return `Paid with proof-of-work: no wallet key set on this server parses, so no x402 payment was signed and nothing was charged, and "${tool.slug}" is a free-tier tool. Paid tools need the key fixed (payment.info names it).`;
  if (pow.why === "short") return `Paid with proof-of-work, not the wallet: the wallet holds too little for this ${price} call (${balancesText(pow.rows)}) and "${tool.slug}" is a free-tier tool. Nothing was signed or charged. Free tools keep working with an empty wallet; paid tools need funds or a credits key (payment.info says how).`;
  if (pow.why === "credits-refused") return `Paid with proof-of-work, not credits: the credits key was refused (${pow.detail}) and "${tool.slug}" is a free-tier tool. Nothing was debited.`;
  return `Paid with proof-of-work, not the wallet: the wallet's payment for this ${price} call was refused because the wallet holds too little, and "${tool.slug}" is a free-tier tool, so it ran free.${pow.noCharge ? " The x402 payment was refused before it settled, so nothing was charged." : ""}${pow.held || ""} Free tools keep working with an empty wallet; paid tools need funds or a credits key (payment.info says how).`;
}
const PAID_WITH_META_KEY = "tools.agent402/paid-with";

/** A 402 body that says the paying wallet holds too little (or has no account
 *  for the asset): the parsed body, or null for any other answer. */
function fundingRefusalOf(text) {
  if (typeof text !== "string" || text.length > 256 * 1024) return null;
  let doc = null;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  return (doc.reason === "insufficient-funds" || doc.reason === "no-token-account") && doc.retry !== "fund-gateway-deposit" ? doc : null;
}

/** Whether any server's 402 says in its own words that the wallet holds too little (its offer's `error`, or its body). */
async function saysShortOfFunds(res) {
  let words = await bodyTextOf(res.clone()).catch(() => "");
  const h = res.headers.get("payment-required");
  if (h && h.length <= 65536) { try { words += ` ${JSON.parse(Buffer.from(h, "base64").toString("utf8"))?.error || ""}`; } catch { /* none */ } }
  return /insufficient[ _-]?(funds|balance)/i.test(words);
}

// What a credits key pays, in words: the gate's own three refusals
// (src/credits.js: identity-bound, third-party-purchase, not-priced).
const CREDITS_COVER_WORDS = "credits pay most of them: every paid tool on Agent402's own services except the ones tied to a wallet's identity (memory, usage, receipts, attest, feedback, a browser session) and the routes that buy from an outside seller, which need a wallet";
/** Whether only a wallet pays this tool. The service's own mark decides
 *  (`creditsPay` on /api/pricing). A row with none (an older server, or one not
 *  selling credits) is read by what it says of itself and by the names the
 *  gate refuses: memory, the routes that buy from an outside seller. */
const OUTSIDE_SELLER_TOOLS = /^(route-execute(-[a-z]+)?|seller-payability|decide-execute|flight-[a-z-]+)$/;
function walletOnlyTool(t) {
  if (t.computePayable) return false;
  if (typeof t.creditsPay === "boolean") return !t.creditsPay;
  return t.walletBound === true || t.category === "memory" || OUTSIDE_SELLER_TOOLS.test(t.slug);
}
/** The one count payment.info states, wherever it states it: the tools
 *  proof-of-work does not pay, split into those credits pay and those only a
 *  wallet pays. */
function paidToolCounts() {
  const rows = [...catalog.values()].filter((t) => !t.computePayable);
  const walletOnly = rows.filter(walletOnlyTool).length;
  return { needPayment: rows.length, walletOnly, creditsPay: rows.length - walletOnly };
}
/** How a tool is paid, for a search row: a card buyer's way first. */
function paymentWords(t) {
  if (t.computePayable) return "free via proof-of-work, a credits key, or USDC from a wallet";
  if (walletOnlyTool(t)) return "USDC from a wallet only (a credits key does not pay this tool)";
  return `${CREDITS_ONLY ? "your credits key" : "a credits key (bought by card)"}, or USDC from a wallet`;
}
/** How the tools that need payment are paid: the same counts, and the rule in words. */
function paidToolsHow() {
  const { needPayment, creditsPay, walletOnly } = paidToolCounts();
  return {
    card: `prepaid credits bought by card (${BASE}/credits)`,
    wallet: "a wallet funded with USDC (x402), on every tool that needs payment",
    creditsPay,
    walletOnly,
    of: needPayment,
    rule: CREDITS_COVER_WORDS,
  };
}

/** A credits key that is set but is not one (so it is never sent), in a sentence; "" otherwise. */
const badCreditsKeyText = () => (CREDITS_KEY && !HAS_CREDITS ? ` ${CREDITS_KEY_NAME} is set, but it is not a credits key (a402_ followed by 32 to 64 letters, digits, - or _)${/\s/.test(CREDITS_KEY) ? ": it has a space or a line break inside it" : ""}, so it was not sent: copy the whole key again, or run \`${pasteCommand("login")}\`. The value is never printed.` : "");

/** How to store a credits key here, once credits are bought. */
const cardKeyHow = () => `run \`${pasteCommand("login")}\` in a terminal (it signs in with a code emailed to you and stores the key, with nothing to copy) or set the key as AGENT402_CREDITS_KEY, then restart this MCP server`;

/** Where credits are bought, with what the catalog read says about the sale. */
function cardBuyAt() {
  const sale = creditsSale();
  return sale.onSale === true ? sale.buy : `${BASE}/credits${sale.onSale === false ? " (new credits are not on sale right now; a key already issued keeps working)" : " (the page says whether packs are on sale)"}`;
}

/** The card route in one sentence, for an answer that leads with another way to pay. */
const cardRouteText = () => `To pay by card with no wallet: get prepaid credits at ${cardBuyAt()}, then ${cardKeyHow()}${HAS_WALLET ? "; the credits key goes in place of the wallet key (a wallet key wins while both are set)" : ""}.`;

/** The card route first, in plain words: what a person with a card and no wallet does. */
const cardFirstText = () => `Pay by card, with no wallet and no crypto: get prepaid credits at ${cardBuyAt()}, then ${cardKeyHow()}. An assistant that takes a hosted connector (${BASE}/mcp) can skip the key: where the hosted sign-in is offered, ${BASE}/credits names the address to add and you sign in there by email.`;

/** The two ways to set up a wallet here. */
const walletSetupText = () => `\`npx -y agent402-mcp@${AGENT402_MCP_VERSION} wallet new\` makes one on this computer and prints its address (send it a few dollars of USDC on Base, no ETH needed), or \`npx -y agent402-mcp@${AGENT402_MCP_VERSION} setup\` stores the key of a wallet you already have (AGENT_KEY for USDC on Base, SOLANA_AGENT_KEY for USDC on Solana, also work); then restart this MCP server.`;

function walletRequiredText(tool) {
  // A tool credits do not pay: a card buyer is never sent to the credits page for it.
  if (walletOnlyTool(tool)) {
    return [
      `Not run: "${tool.slug}" costs ${callPriceLabel(tool)} a call and is paid from a wallet only (neither a credits key nor proof-of-work pays this tool). No payment was sent.`,
      `To pay it: ${walletSetupText()}`,
      `Most other paid tools take a credits key bought by card, with no wallet: payment.info says how. Free tools keep working meanwhile. Pricing and details: ${BASE}/tools/${tool.slug}`,
    ].join(" ");
  }
  return [
    `Not run: "${tool.slug}" costs ${callPriceLabel(tool)} a call and no way to pay is set up on this server yet (proof-of-work does not pay this tool). No payment was sent.${badCreditsKeyText()}`,
    `(1) ${cardFirstText()} Credits pay per successful call on Agent402's own services.`,
    `(2) Or pay from a wallet: ${walletSetupText()}`,
    `Free tools keep working meanwhile. Pricing and details: ${BASE}/tools/${tool.slug}`,
  ].join(" ");
}

/**
 * What a refused credits call says (the gate's 402, src/credits.js): what
 * happened in one sentence, that nothing was charged for the refused call,
 * the balance when the gate gave it, and the one page that fixes it.
 */
function creditsRefusalText(tool, body) {
  const b = body && typeof body === "object" ? body : {};
  const price = callPriceLabel(tool);
  const balancePage = `${BASE}/credits/account`;
  const sale = creditsSale();
  const bal = typeof b.balanceUsd === "number" ? ` The balance is $${b.balanceUsd}.` : "";
  const notCharged = "The credits balance was not charged for this call: it is charged only for a call that succeeds.";
  const buyMore = b.topup || sale.buy
    ? `Add credits by card in one step, signed in at ${balancePage} (Add to balance), then call the tool again.`
    : `${b.topupNote || `${sale.note[0].toUpperCase()}${sale.note.slice(1)}.`}${b.pay ? ` (${b.pay})` : ""}`;
  const newKey = `Get credits at ${cardBuyAt()} or sign in at ${balancePage} to see your balances, then ${cardKeyHow()}.`;
  const what =
    b.reason === "insufficient" ? [`the balance is too low for it`, buyMore]
    : b.reason === "unknown" || b.reason === "malformed" ? [`the service does not recognize ${CREDITS_KEY_NAME} (it may be mistyped or cut short, or it was revoked, refunded or replaced by a newer key)`, newKey]
    : b.reason === "disabled" ? [`this credits key is switched off`, `Sign in at ${balancePage} to see why; an unspent balance stays refundable there.`]
    : b.reason === "combined" ? [`this credits key stopped working because its balance was combined into another one${/^[0-9a-f]{12}$/.test(String(b.combinedInto)) ? ` (key id ${b.combinedInto})` : ""}`, `The money is there: use that balance's key, or sign in at ${balancePage} to issue a new key for it.`]
    : b.reason === "frozen" ? [`the balance is on hold while a payment that loaded it is reviewed`, `It pays again once the review ends; ${balancePage} shows its state.`]
    : b.reason === "over_call_limit" ? [`it is above the per-call limit${b.limitUsd != null ? ` of $${b.limitUsd}` : ""} set on this balance`, `Change the limit at ${balancePage}.`]
    : b.reason === "over_daily_limit" ? [`it would pass the daily limit${b.limitUsd != null ? ` of $${b.limitUsd}` : ""} set on this balance`, `It resets at 00:00 UTC; change the limit at ${balancePage}.`]
    : b.reason === "category_blocked" ? [((tool, label) => {
      const uses = tool ? `it ${b.blockedToolOptional === true ? "can use" : "uses"} ${tool} or its data, which` : "";
      if (b.categoryAlso === true && label) return tool ? `${uses} for the "May not buy" list also counts as "${label}", a topic this balance blocks` : `for the "May not buy" list, it also counts as "${label}", a topic this balance blocks`;
      return `${tool ? `${uses} is in` : "it is in"} ${label ? `the topic "${label}", which` : "a topic"} the "May not buy" list on this balance blocks`;
    })(typeof b.blockedTool === "string" && /^[a-z0-9-]{1,80}$/.test(b.blockedTool) ? b.blockedTool : "", typeof b.categoryLabel === "string" && b.categoryLabel ? b.categoryLabel.slice(0, 80) : ""), `Change the list at ${balancePage}.`]
    : b.reason === "approval_required" && b.approvalState === "approved" ? [`its approval was just given on the balance page`, `Call the tool again now with the same input to run it.`]
    : b.reason === "approval_required" ? [`it is above the "Ask me above" amount${b.limitUsd != null ? ` of $${b.limitUsd}` : ""} set on this balance, so it waits for the person who holds the balance to approve it`, `They approve or decline it signed in at ${balancePage}. Once it is approved, call the tool again within 10 minutes with the same input${typeof b.expiresAt === "string" ? `; the request ends at ${b.expiresAt.slice(0, 40)}` : ""}. A changed input is asked about again.`]
    : b.reason === "approval_denied" ? [`the person who holds the balance declined it`, `Do not send it again unless they ask you to.`]
    : b.reason === "approval_unavailable" ? [`it is above the "Ask me above" amount${b.limitUsd != null ? ` of $${b.limitUsd}` : ""} set on this balance, and the person who holds it cannot be asked right now`, `Try again later, or the amount can be changed at ${balancePage}.`]
    : b.reason === "daily_cap" ? [`the daily spending cap is reached${b.capUsd != null ? ` ($${b.spentTodayUsd} of $${b.capUsd} spent today)` : ""}`, `It resets at 00:00 UTC; raise the cap at ${balancePage}.`]
    : b.reason === "identity-bound" || b.reason === "third-party-purchase" || b.reason === "not-priced" ? [`credits do not pay this tool: ${String(b.error || "it is sold for a wallet payment only").replace(/\.\s*$/, "")}`, `It needs a wallet (\`npx -y agent402-mcp@${AGENT402_MCP_VERSION} wallet new\`); your credits still pay the other paid tools.`]
    // A 402 with no credits reason is the service's ordinary payment request: the key was not taken as a credits key.
    : !b.reason && !b.error ? [`the service did not accept ${CREDITS_KEY_NAME} as payment`, newKey]
    : [`the credits key was refused for it (${String(b.error || "no reason given").replace(/\.\s*$/, "").slice(0, 200)})`, buyMore];
  return `Not run: "${tool.slug}" costs ${price} a call and ${what[0]}.${bal} ${notCharged} ${what[1]} Free tools keep working meanwhile.`;
}

// ---------------------------------------------------------------------------
// What THIS call will actually be asked to pay.
//
// The catalog price is the ROUTE's list price, and it is not always the amount
// in the challenge: a route may quote per request from the body (a token-
// metered route, or a chat route priced by the model named in it). A cap
// enforced against the list price is therefore not a cap at all, so both paid
// paths read the amount out of the 402 before spending anything.
//
// The preflight carries no payment header and no credits key, so it can only
// ever draw an unpaid 402 - it never signs and never debits. Only the credits
// path sends one: it has no signing step, so the preflight's quote is what its
// caps are checked against. The wallet path sends none; its caps hold at
// signing (guardSigning in getPayFetch). Only run when a ceiling is
// configured: with none, the number changes nothing and the round trip is
// pure cost.
const CAPS_CONFIGURED = Number.isFinite(MAX_PER_CALL) || Number.isFinite(BUDGET) || LEDGER.enabled;

/** The accepts array, at the top level or under the envelope keys sellers wrap it in. */
function acceptsOf(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj.accepts) && obj.accepts.length) return obj.accepts;
  for (const k of ["payment", "x402", "paymentRequired", "payment_required"]) {
    const nested = obj[k];
    if (nested && typeof nested === "object" && Array.isArray(nested.accepts) && nested.accepts.length) return nested.accepts;
  }
  return null;
}

/** The quoted price for this request, or `listUsd` when no 402 can be read.
 *  x402 v2 carries the challenge base64 in the PAYMENT-REQUIRED header and
 *  leaves the body `{}`; v1 sellers put it in the body. Header first.
 *
 *  Each accept is priced from the known-asset table (./known-assets.js), never
 *  from a decimals value the seller sends. The credits gate debits the route's
 *  own quote, and no accept is below it (a chain premium or price floor only
 *  raises an accept), so the cheapest known accept is the price: counting the
 *  dearest would charge the budget for another chain's floor. */
async function quotedUsd(url, init, listUsd) {
  if (!CAPS_CONFIGURED) return { usd: listUsd };
  const q = await unpaidQuote(url, init);
  if (!q || q.min == null) return { usd: listUsd };
  // Larger of the two: an understated catalog must not lower the ceiling.
  return { usd: Math.max(listUsd, q.min) };
}
/** The priced options of an unpaid request's 402, or null when none can be read. */
async function unpaidQuote(url, init) {
  let q = null;
  try {
    const pre = await ownFetch(url, init);
    if (pre.status !== 402) return null;
    const header = pre.headers.get("payment-required");
    let accepts = null;
    if (header) {
      try { accepts = acceptsOf(JSON.parse(Buffer.from(header.trim(), "base64").toString("utf8"))); q = quoteOf(accepts); } catch { q = null; }
    }
    if (!q) {
      let body = null; try { body = await jsonOf(pre); } catch { body = null; }
      accepts = acceptsOf(body);
      q = quoteOf(accepts);
    }
    // The accepts themselves, so payment.info can say when none can be signed here.
    if (q) q.accepts = accepts;
  } catch { return null; /* no readable 402: the advertised price */ }
  return q;
}

// A refused call's tool text. A 402 body from an x402 v2 seller may also carry
// the whole PaymentRequired offer (this server copies its PAYMENT-REQUIRED
// header into the body), which is kilobytes of accepts and extension schemas
// an agent cannot act on in text. Keep the refusal's own fields (error,
// reason, hint, retry) and say where the offer is; any other body is returned
// as it came.
/** True when a failed paid answer says its payment was settled before the
 *  call ran (charged: true, retry: "same-payment"). Read from a copy. */
async function settledFirstFailure(res) {
  try {
    const body = typeof res?.clone === "function" ? await jsonOf(res.clone()) : null;
    return !!body && typeof body === "object" && body.charged === true && body.retry === "same-payment";
  } catch { return false; }
}
/** True when a failed answer says in its body that nothing was charged
 *  (charged: false). Read from a copy. */
async function notChargedAnswer(res) {
  try {
    const body = typeof res?.clone === "function" ? await jsonOf(res.clone()) : null;
    return !!body && typeof body === "object" && body.charged === false;
  } catch { return false; }
}
/** Whether a trusted service's failed paid answer leaves the payment's outcome
 *  open: a fault of its own that does not say, the first copy still running,
 *  or a transfer that may still land. Read from a copy. */
async function outcomeOpen(res) {
  let b = null;
  try { b = await jsonOf(res.clone()); } catch { b = null; }
  const said = b && typeof b === "object" ? b : {};
  if (said.charged === false) return false;
  if (res.status === 402) return said.retry === "same-payment" || /^settlement-(?:unconfirmed|pending)$/.test(String(said.reason || ""));
  if (res.status === 409) return said.reason !== "consumed";
  return res.status >= 500;
}
/** A 409 that says this call was charged once and its answer is gone. */
async function chargedBefore(res) {
  if (res.status !== 409) return false;
  try { const b = await jsonOf(res.clone()); return b?.charged === true && b?.reason === "consumed"; } catch { return false; }
}
/** Send the payment kept for this same call again: { res } when it is
 *  answered, { out } when this call must end here (its outcome is still open,
 *  or it was taken and its answer is gone), null when nothing is kept or the
 *  payment can no longer pay, so a new one may be signed. */
async function resendOpenPayment(tool, key, send) {
  const open = UNREAD.find(key);
  if (!open) return null;
  const hold = holds.find((h) => h.id === open.held) || null;
  const what = open.payload ? "payment" : "request";
  const letGo = () => { if (hold) dropHold(hold); else if (open.held) HELD.remove(open.held); };
  const spent = () => { const mine = UNREAD.done(open); letGo(); if (mine) addSpent(open.usd); };
  const paid = open.payload ? await paymentHeaderFor(open.payload) : null;
  const header = open.payload ? paid && { ...paid, ...(open.idem ? { "Idempotency-Key": open.idem } : {}) } : { Authorization: `Bearer ${CREDITS_KEY}`, "Idempotency-Key": open.idem };
  if (!header) { UNREAD.done(open); return null; }
  let res;
  for (let again = false; ; again = true) {
    try { res = await send(header); break; } catch (e) {
      if (e instanceof AsyncJobPendingError) return { out: pendingJobResult(tool, e) };
      if (!again && connectionBroke(e)) continue;
      UNREAD.lost(open);
      e.message = `${String(e.message).replace(/\.\s*$/, "")} (this was the ${what} an earlier try of this call already sent, sent again; nothing new was signed).${repeatNote(open)}`;
      throw e;
    }
  }
  if (res.ok) {
    // Counted once and ended when this reply is written; kept if it never is.
    whenReplied((ok) => { const mine = ok ? UNREAD.done(open) : UNREAD.undelivered(open); letGo(); if (mine) addSpent(open.usd); });
    return { res };
  }
  const text = await bodyTextOf(res.clone()).catch(() => "");
  let b = null;
  try { b = JSON.parse(text); } catch { b = null; }
  const failed = (note) => ({ out: { content: [{ type: "text", text: failureText(res.status, text) + note }], isError: true } });
  if (b?.charged === true && b?.reason !== "consumed") { spent(); return failed(` The ${what} an earlier try of this call sent was taken before the call ran, so it counts as spent and is owed back. Nothing new was signed.`); }
  if (res.status === 409 && b?.reason === "consumed") { spent(); return failed(b?.charged === true ? " Nothing new was signed; the one charge counts as spent." : " An earlier try of this call was paid for, its answer did not arrive, and it can no longer be fetched. Nothing new was signed; calling again pays again."); }
  if (res.status !== 409 && res.status < 500 && !(await outcomeOpen(res))) {
    UNREAD.done(open);
    // A credits request answered with a refusal debited nothing, now or before.
    if (!open.payload) letGo();
    return res.status === 402 ? null : failed(" Nothing new was signed.");
  }
  // The first copy is still waiting here: its answer ends the row.
  if (res.status === 409 && !open.lost) return failed(` The same call, sent before this one, is still waiting for its answer. This one sent its ${what} again, so nothing new was ${open.payload ? "signed" : "charged"}. Once that answer has been read, the same call is a new purchase.`);
  return failed(` The ${what} an earlier try of this call sent was sent again, and the answer does not say how it ended.${repeatNote(open, { answered: true })}`);
}
/** The payment header that carries `payload` as it was signed, or null. */
async function paymentHeaderFor(payload) {
  if (!payload || typeof payload !== "object") return null;
  try {
    const { encodePaymentSignatureHeader } = await import("@x402/core/http");
    return { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) };
  } catch { return null; }
}

function failureText(status, text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return text; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || typeof doc.x402Version !== "number") return text;
  const { x402Version: _v, resource: _r, accepts, extensions: _e, ...rest } = doc;
  return JSON.stringify({ ...withoutBlobs(rest), status, paymentOptions: Array.isArray(accepts) ? accepts.length : 0, note: "The full offer is in the PAYMENT-REQUIRED header of this 402." });
}
// A refusal's signed offer (signedOffer, signedOfferPostQuantum: kilobytes of
// base64url a verifier reads from the 402 itself) and the note on its header's
// size are nothing a model can act on in text, so they are left out of the
// tool text, as is any other long unbroken token.
const BLOB_KEYS = new Set(["signedOffer", "signedOfferPostQuantum", "paymentRequiredHeader"]);
const BLOB_VALUE = /^[A-Za-z0-9+/=_.~-]{240,}$/;
function withoutBlobs(v, depth = 0) {
  if (depth > 8 || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => withoutBlobs(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (BLOB_KEYS.has(k) || (typeof x === "string" && BLOB_VALUE.test(x))) continue;
    out[k] = withoutBlobs(x, depth + 1);
  }
  return out;
}

/** A job's progress as MCP notifications/progress, when the caller asked for
 *  progress (a progressToken on the tools/call). Progress only ever rises. */
function progressNotifier(req, extra) {
  const token = req?.params?._meta?.progressToken ?? extra?.mcpReq?._meta?.progressToken;
  // SDK v2 hands handlers ctx.mcpReq.notify; v1 handed extra.sendNotification.
  const send = typeof extra?.mcpReq?.notify === "function" ? (n) => extra.mcpReq.notify(n)
    : typeof extra?.sendNotification === "function" ? (n) => extra.sendNotification(n) : null;
  if (token === undefined || token === null || !send) return null;
  let last = -1;
  return (doc) => {
    const pct = Number.isFinite(doc?.progress) ? Math.round(doc.progress * 100) : 0;
    // MCP requires progress to increase with each notification.
    if (pct <= last) return;
    const value = pct;
    last = value;
    const eta = Number.isFinite(doc?.etaSeconds) ? `, about ${doc.etaSeconds} s left` : "";
    const message = `${jobState(doc) || "running"}${doc?.stage ? `: ${doc.stage}` : ""}${doc?.steps ? ` (${doc.steps.done} of ${doc.steps.total} steps)` : ""}${doc?.progressEstimated ? " (estimated)" : ""}${eta}`;
    send({ method: "notifications/progress", params: { progressToken: token, progress: value, total: 100, message } }).catch(() => {});
  };
}

function isRedirect(r) {
  return r?.type === "opaqueredirect" || (r?.status >= 300 && r?.status < 400);
}

// What this session has spent so far, on every answer of a call it can pay
// for: a line the model reads, and the same figures in _meta.
const SPEND_META_KEY = "tools.agent402/spend";
function sessionSpend() {
  const held = heldNow();
  return {
    spentUsd: Number(spentUsd.toFixed(6)),
    heldUsd: Number(held.toFixed(6)),
    budgetUsd: BUDGET === Infinity ? null : BUDGET,
    remainingUsd: BUDGET === Infinity ? null : Number(Math.max(0, BUDGET - spentUsd - held).toFixed(6)),
  };
}
// The balance the service stated on the last credits call; null before one.
let creditsLeftUsd = null;
function withSpend(out) {
  if (!HAS_WALLET && !HAS_CREDITS) return out;
  const s = sessionSpend();
  const line = `Spent this session: $${s.spentUsd}${s.heldUsd ? `, $${s.heldUsd} held` : ""}${s.budgetUsd === null ? "" : `; $${s.remainingUsd} left of AGENT402_BUDGET $${s.budgetUsd}`}.${HAS_CREDITS && creditsLeftUsd !== null ? ` Credits balance: $${creditsLeftUsd}.` : ""}`;
  // A refusal's text reaches the agent as the seller wrote it.
  const content = out.isError ? out.content : [...out.content, { type: "text", text: line }];
  return { ...out, content, _meta: { ...out._meta, [SPEND_META_KEY]: s } };
}
// The balance tools read this package's own wallet when called with no
// address ("what's my balance?" is the common first call): the EVM wallet
// (AGENT_KEY or the stored key), or for wallet-balances on a Solana network
// the Solana wallet (SOLANA_AGENT_KEY), which is also what wallet-balances
// with no network reads when the Solana wallet is the only one (sent with
// network "solana": the server's own default is Base). With no such wallet the call keeps no
// address, and the required-field check refuses it before anything is paid.
const OWN_ADDRESS_SLUGS = new Set(["wallet-balance", "wallet-balances", "usdc-balance", "token-balances"]);
const OWN_ADDRESS_NOTE = "Called with no address, agent402-mcp reads its own wallet's address.";
/** True when the wallet a default for `slug` would read is configured. */
const ownAddressListed = (slug) => OWN_ADDRESS_SLUGS.has(slug) && Boolean(AGENT_KEY || (slug === "wallet-balances" && SOLANA_AGENT_KEY));
/** `args` with this package's own wallet address filled in as `address`, and
 *  the line that says so, or null when the call names an address (under any
 *  accepted name), the tool is not a balance tool, or no matching wallet is set. */
async function ownAddressDefault(tool, args) {
  if (!OWN_ADDRESS_SLUGS.has(tool?.slug)) return null;
  const a = servedInputOf(tool.method, args);
  const given = (k) => a[k] !== undefined && a[k] !== null && String(a[k]).trim() !== "";
  if (["address", ...(tool.inputAliases?.address ?? [])].some(given)) return null;
  const net = String(a.network ?? "").trim();
  // The server reads Base when the call names no network; with only a Solana
  // wallet configured that default has nothing to read, so the call is sent
  // for the Solana wallet with its network named.
  const solanaOnly = tool.slug === "wallet-balances" && !net && !AGENT_KEY && Boolean(SOLANA_AGENT_KEY);
  const solana = tool.slug === "wallet-balances" && (/^solana/i.test(net) || solanaOnly);
  let address = null;
  try {
    if (solana) address = SOLANA_AGENT_KEY ? (await solanaSigner()).address : null;
    else if (AGENT_KEY) { const { privateKeyToAccount } = await import("viem/accounts"); address = evmAccount(privateKeyToAccount).address; }
  } catch { address = null; }
  if (!address) return null;
  const base = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  return { args: { ...base, address, ...(solanaOnly ? { network: "solana" } : {}) }, note: `No address was given, so this call read this server's own ${solana ? "Solana " : ""}wallet, ${address}${solanaOnly ? ", on Solana" : ""}.` };
}
const callEndpoint = async (tool, args, opts) => {
  const own = await ownAddressDefault(tool, args);
  const out = await sendCall(tool, own ? own.args : args, opts);
  return withSpend(own && !out.isError ? { ...out, content: [...(out.content ?? []), { type: "text", text: own.note }] } : out);
};

/** How long payment.info waits for the credits balance. */
const CREDITS_READ_MS = 5_000;
/** Most calls one payment.info estimate prices. */
const MAX_ESTIMATE_CALLS = 200;
/** The request `args` make of `tool`: its URL, and the method with a JSON body or none. */
function requestOf(tool, args) {
  const url = new URL(`${BASE}${tool.path}`);
  const init = { method: tool.method, headers: { Accept: "application/json" } };
  if (tool.method === "GET") {
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
  } else {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(args);
  }
  return { url, init };
}
/** What a list of calls would cost, with nothing paid: the catalog price, 0 for
 *  a call proof-of-work pays, and the request's own unpaid 402 where the price
 *  depends on it. */
async function estimateCalls(calls) {
  if (!Array.isArray(calls) || !calls.length || calls.length > MAX_ESTIMATE_CALLS) throw new Error(`"calls" takes 1 to ${MAX_ESTIMATE_CALLS} entries of { slug, params }`);
  const rows = [];
  for (const c of calls) {
    const tool = catalog.get(String(c?.slug ?? ""));
    if (!tool) throw new Error(`unknown tool slug "${String(c?.slug ?? "").slice(0, 80)}" in "calls"`);
    const listUsd = parseFloat(String(tool.price).replace(/[^0-9.]/g, "")) || 0;
    // Free only when proof-of-work will pay it: with a wallet set a free-tier
    // tool is paid like any other unless AGENT402_PREFER_POW is on, and with
    // only a credits key it is free unless that setting is off.
    if (tool.computePayable && (PREFER_POW || (!HAS_WALLET && !HAS_CREDITS))) { rows.push({ slug: tool.slug, usd: 0, basis: "free" }); continue; }
    if (!tool.quoted) { rows.push({ slug: tool.slug, usd: listUsd, basis: "list" }); continue; }
    const p = paramsObject(c.params, "payment.info");
    if (!p.ok) throw new Error(p.text);
    const local = withLocalFiles(tool, p.value);
    if (local.refusal) throw new Error(`"${tool.slug}" in "calls": ${local.refusal}`);
    const { url, init } = requestOf(tool, local.args);
    const q = await unpaidQuote(url, { ...init, redirect: "manual" });
    // With a wallet set, a route whose 402 offers no scheme this package
    // signs is flagged (./x402-schemes.js), so it is known before a call.
    const cannot = HAS_WALLET && q?.accepts ? unpayableSchemes(q.accepts, WALLETS, { version: AGENT402_MCP_VERSION }) : null;
    const flag = cannot ? { payableHere: false, unpayableScheme: { offered: cannot.offered, signs: cannot.signs, unknownSchemes: cannot.unknownSchemes, note: cannot.text } } : {};
    rows.push(q?.min != null ? { slug: tool.slug, usd: q.min, basis: "quote", ...flag } : { slug: tool.slug, usd: listUsd, basis: "list", ...flag });
  }
  const totalUsd = Number(rows.reduce((a, r) => a + r.usd, 0).toFixed(6));
  const left = sessionSpend().remainingUsd;
  return { totalUsd, calls: rows, withinBudget: left === null || totalUsd <= left, note: "Nothing was run or paid. A chain with a settlement premium adds it to each call paid there." };
}

/** The tool result for a call missing a required field: nothing was sent. */
function missingFieldsResult(tool, missing) {
  const names = missing.map((k) => `"${k}"`);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
  return {
    content: [{ type: "text", text: `Refused without paying: "${tool.slug}" requires ${list}, missing from this call. Nothing was sent, signed, charged or held. Add ${missing.length > 1 ? "them" : "it"} and call again (catalog.find shows each tool's inputSchema).` }],
    isError: true,
  };
}

/** The folders a local file may be read from (./local-files.js): the media
 *  folder, the working folder and AGENT402_INPUT_DIRS, judged on each call. */
function localRoots() {
  return inputRoots({ mediaDir: mediaChoice?.dir ?? plannedOutputDir().dir });
}
/** `args` with each local image file named in an image field read in as a
 *  data: URL, or { refusal }; nothing is sent either way. */
function withLocalFiles(tool, args) {
  return resolveLocalFiles(tool, args, { roots: localRoots().roots, maxBodyBytes: tool.maxBodyBytes });
}
/** The tool result for a local file this package will not read: nothing was sent. */
function localFileRefusalResult(tool, why) {
  return {
    content: [{ type: "text", text: `Refused without paying: "${tool.slug}" was not sent: ${why}. Nothing was sent, signed, charged or held.` }],
    isError: true,
  };
}

/** The tool result for a free run that did not go through on a server that pays with credits. */
function freeRunFailedResult(tool, why) {
  return {
    content: [{ type: "text", text: `Not run: "${tool.slug}" is a free-tier tool and its free proof-of-work run did not go through: ${String(why).slice(0, 300)}. No credits were used: the credits key was not sent. Call the tool again, or set AGENT402_PREFER_POW=off on this MCP server to pay ${callPriceLabel(tool)} a call for it from your credits.` }],
    structuredContent: { slug: tool.slug, paid: false, charged: false, freeRun: "failed" },
    isError: true,
  };
}

async function sendCall(tool, args = {}, { onProgress = null } = {}) {
  // A local image file named in a field that takes an image (a file:// URL or
  // an absolute path) is read and sent as a data: URL, from the allowed
  // folders only, before anything is priced or paid (./local-files.js).
  const local = withLocalFiles(tool, args);
  if (local.refusal) return localFileRefusalResult(tool, local.refusal);
  args = local.args;
  // A call missing a field the tool's published inputSchema lists as
  // required (that `required` list is the contract) is answered here, before
  // any payment is signed, a credits key is sent or proof of work is solved,
  // unless it carries another name the service accepts for that field
  // (./required-fields.js). A field the service defaults is not on the list.
  const missing = missingRequired(tool, args);
  if (missing.length) return missingFieldsResult(tool, missing);
  const { url, init } = requestOf(tool, args);
  // A slow route runs as a job (./async-job.js): the paid call asks for one,
  // and the job link is polled (free) until the answer is ready.
  // With async off, a route that needs a header either way says how long to
  // wait (async.preferWait), so the call waits on the connection instead.
  const asyncHeaders = shouldRequestAsync(tool.async, ASYNC_MODE) ? { Prefer: "respond-async" }
    : typeof tool.async?.preferWait === "string" && /^wait=\d+$/.test(tool.async.preferWait) ? { Prefer: tool.async.preferWait } : {};
  const job = (r) => awaitJob(r, { baseUrl: BASE, fetchImpl: ownFetch, timeoutMs: ASYNC_TIMEOUT_MS, onProgress, slug: tool.slug });
  // Read to the end before the payment behind it counts as answered. A
  // redirect is refused by the caller, unread.
  const collect = async (r, opts) => (isRedirect(r) ? r : readWhole(await job(await readWhole(r)), opts));

  // A request that can carry a payment never follows a redirect: followed, it
  // would pay another origin's 402, or forward a signature already made to
  // another host, and return that host's answer as this tool's.
  const paidInit = { ...init, redirect: "manual" };
  const redirectRefusal = (r) => {
    const loc = r.headers.get("location");
    const to = loc ? new URL(loc, url).href : null;
    return { content: [{ type: "text", text: `Refused: ${url.href} answered a paid call to "${tool.slug}" with HTTP ${r.status || "redirect"}${to ? ` pointing to ${to}` : ""}. Paid requests never follow redirects${to ? `; if that is the address you meant, set AGENT402_URL to ${new URL(to).origin}` : ""}.` }], isError: true };
  };

  let res;
  let heldNote = "";
  // A paid call the default host served under its first-call allowance:
  // nothing was charged, and the signed payment is held, not spent
  // (firstCallGrant).
  let freeGrant = false;
  // The refused first payment's hold, said on a served sponsored retry.
  let firstNote = "";
  // A tool proof-of-work can pay (the pure-CPU free tier) is solved up front,
  // which skips the 402 round-trip (challenges are single-use and tool-scoped).
  const powCall = async () => {
    const challenge = await getDiscoveryJson(`proof-of-work challenge for "${tool.slug}"`, `${BASE}/api/pow/challenge?slug=${encodeURIComponent(tool.slug)}`);
    // Solved on a worker thread (./pow-solver.js), so this server keeps
    // answering the client while it searches; a difficulty above 28 bits is
    // refused rather than searched.
    const nonce = await solvePowAsync(challenge);
    if (typeof challenge.token !== "string" || !challenge.token) throw new Error(`the proof-of-work challenge for "${tool.slug}" carried no token`);
    return ownFetch(url, { ...init, headers: { ...init.headers, "X-Pow-Solution": `${challenge.token}:${nonce}` } });
  };
  // With a wallet or a credits key set, a free-tier tool is still paid with
  // proof-of-work when the setting asks for it, when no wallet key parses, or
  // when the wallet is known to hold less than the price (freeInstead): an
  // empty wallet never turns a free tool into a refusal. `pow` is why.
  let pow = await freeInstead(tool, listUsdOf(tool));
  // Whether a signed payment left this process on this call.
  let paymentSent = false;
  // A dearer option of the 402 that a balance read covers, when the cheaper
  // one taken had no balance read (withCoveredNetwork's onCovers).
  let covers = null, paidAccept = null; // the offer signed for, when a payment was made
  // The same call, whose payment was sent and whose answer never arrived.
  const openKey = `${tool.slug}\n${JSON.stringify(args)}`;
  const again = (HAS_WALLET || HAS_CREDITS) && UNREAD.find(openKey)
    ? await resendOpenPayment(tool, openKey, async (header) => collect(await ownFetch(url, { ...paidInit, headers: { ...init.headers, ...asyncHeaders, ...header } })))
    : null;
  if (again?.out) return again.out;
  if (again) {
    res = again.res;
    paymentSent = true;
    pow = null;
  } else if (pow && CREDITS_ONLY) {
    // The free run is all this call tries: when proof-of-work cannot be solved
    // or is refused, the credits key is not sent in its place without a word.
    try { res = await powCall(); } catch (e) { return freeRunFailedResult(tool, e.message); }
    if (res.status === 402) return freeRunFailedResult(tool, "the service refused the proof-of-work");
  } else if (pow) {
    res = await powCall();
  } else if (callerGone()) {
    return canceledResult();
  } else if (!HAS_WALLET && HAS_CREDITS) {
    // Credits key: same budget guards as the wallet path, against the same
    // number - the credits gate holds and debits what the 402 quotes for THIS
    // body, not the route's list price.
    const listUsd = parseFloat(String(tool.price).replace(/[^0-9.]/g, "")) || 0;
    const { usd: price } = await quotedUsd(url, paidInit, listUsd);
    if (price > MAX_PER_CALL) {
      return { content: [{ type: "text", text: `Refused: "${tool.slug}" is quoted $${price} for this request${price !== listUsd ? ` (list price ${tool.price})` : ""}, above the ${MAX_PER_CALL_CAP.setting} cap of $${MAX_PER_CALL}. Raise ${MAX_PER_CALL_CAP.setting}, or set it to 0 or off, on this MCP server to allow it.` }], isError: true };
    }
    // Checked and reserved with no await in between, against what is spent,
    // held and in flight, so concurrent calls cannot each pass against the
    // same total; the reservation stays until the outcome is booked.
    const inFlight = pendingUsd();
    const heldUsd = heldNow();
    if (spentUsd + heldUsd + inFlight + price > BUDGET) {
      return { content: [{ type: "text", text: `Refused: session budget exhausted ($${spentUsd.toFixed(4)} of $${BUDGET} spent${heldUsd ? `, $${heldUsd.toFixed(4)} held for calls whose outcome is unknown` : ""}${inFlight ? `, $${inFlight.toFixed(4)} in flight` : ""}; "${tool.slug}" is quoted $${price} for this request). Raise AGENT402_BUDGET (or set it to off) on this MCP server to continue.` }], isError: true };
    }
    if (heldFull()) return { content: [{ type: "text", text: `Refused without paying: ${heldFullNote()}.` }], isError: true };
    // Other servers' held rows and open session deposits count against the
    // daily and monthly caps here as on the wallet path (signAllowance).
    const capRefusal = LEDGER.refusal(price, tool.slug, { otherUsd: heldUsd + inFlight + (Number.isFinite(ledgerLeft()) ? otherServersHeldUsd() : 0) });
    if (capRefusal) return { content: [{ type: "text", text: capRefusal }], isError: true };
    const entry = { usd: price };
    pendingSpend.add(entry);
    // Kept on disk while the request is out (./held-payments.js), so a
    // restart, or another server, counts it until its outcome is booked.
    const sentRow = HELD.add(price, Infinity);
    // The gate debits a key only on a final 200, but once the request left
    // this process an answer that never arrived (a dropped connection, a
    // timeout, a redirect) or a 5xx that does not say charged: false may
    // stand for a debit already made, so its amount is held.
    const idem = `a402mcp2-${randomBytes(12).toString("hex")}`;
    const unread = watchCaller(UNREAD.sent(openKey, { idem, usd: price, held: sentRow }));
    const sendCredits = () => ownFetch(url, { ...paidInit, headers: { "Idempotency-Key": idem, ...init.headers, ...asyncHeaders, Authorization: `Bearer ${CREDITS_KEY}` } });
    // Its outcome is not known: held, and kept for the same call made again.
    let lost = false, counted = false;
    const keep = () => { lost = true; UNREAD.lost(unread, { held: holdPayment(price).id }); };
    const heldText = ` The request carried this credits key and its outcome is unknown, so ${BUDGET === Infinity ? `$${price} is counted as possibly spent in this session` : `$${price} stays held against AGENT402_BUDGET for this session`} (and, across a restart, for up to a day). Your balance page shows what was debited: ${BASE}/credits/account.`;
    try {
      // Sent once more, under the same Idempotency-Key, when the connection
      // breaks before the whole answer is in.
      for (let again = false; ; again = true) {
        try {
          const r = await sendCredits();
          if (isRedirect(r)) {
            holdPayment(price);
            const out = redirectRefusal(r);
            out.content[0].text += heldText;
            return out;
          }
          res = await collect(r, { strict: !again });
          break;
        } catch (e) {
          if (e instanceof AsyncJobPendingError) { addSpent(price); counted = true; return pendingJobResult(tool, e); }
          if (!again && connectionBroke(e)) continue;
          keep();
          e.message = `${String(e.message).replace(/\.\s*$/, "")}.${repeatNote(unread)} Your balance page shows what was debited: ${BASE}/credits/account.`;
          throw e;
        }
      }
      if (res.headers?.get?.("x-credits-balance")) { const left = Number(res.headers.get("x-credits-balance")); if (Number.isFinite(left)) creditsLeftUsd = left; }
      // Charged for the first copy, whose answer was cut and cannot be sent again.
      if (res.ok || await chargedBefore(res)) { addSpent(price); counted = res.ok; }
      else if ((res.status >= 500 && !(await notChargedAnswer(res))) || (res.status === 409 && await outcomeOpen(res))) { keep(); heldNote = `${repeatNote(unread, { answered: true })} Your balance page shows what was debited: ${BASE}/credits/account.`; }
    } finally {
      if (counted) endWithReply(unread); else if (!lost) UNREAD.done(unread);
      HELD.remove(sentRow);
      pendingSpend.delete(entry);
    }
    if (res.status === 402) {
      let body = {}; try { body = await jsonOf(res.clone()); } catch { /* plain */ }
      const said = `${body.error || "payment required"}${body.balanceUsd != null ? `, balance $${body.balanceUsd}` : ""}`;
      if (tool.computePayable) {
        // A key that cannot cover a free-tier tool: the gate debited nothing
        // (it debits only a 200), and proof-of-work pays it.
        pow = { why: "credits-refused", detail: String(said).slice(0, 200) };
        heldNote = "";
        res = await powCall();
      } else {
        return { content: [{ type: "text", text: creditsRefusalText(tool, body) }], structuredContent: { slug: tool.slug, paid: false, charged: false, creditsRefusal: { reason: body.reason || null, balanceUsd: typeof body.balanceUsd === "number" ? body.balanceUsd : null, priceUsd: typeof body.priceUsd === "number" ? body.priceUsd : null, balancePage: `${BASE}/credits/account` } }, isError: true };
      }
    }
  } else if (HAS_WALLET) {
    // The signing guard (installed on every key-built client, getPayFetch)
    // holds the payment that is signed to the caps and refuses an asset it
    // cannot price, so no unpaid preflight is sent: the paid request's own 402
    // is the one quote, read once, at signing. The list price is checked here
    // first only because it costs no request: the quote is never below it for
    // the cap's purposes (an understated catalog must not lower the ceiling).
    const price = listUsdOf(tool);
    if (price > MAX_PER_CALL) {
      return {
        content: [{ type: "text", text: `Refused without paying: "${tool.slug}" lists at ${tool.price}, above the ${MAX_PER_CALL_CAP.setting} cap of $${MAX_PER_CALL}. Raise ${MAX_PER_CALL_CAP.setting}, or set it to 0 or off, on this MCP server to allow it.` }],
        isError: true,
      };
    }
    const inFlight = pendingUsd();
    const heldUsd = heldNow();
    if (spentUsd + heldUsd + inFlight + price > BUDGET) {
      return {
        content: [{ type: "text", text: `Refused without paying: session budget exhausted ($${spentUsd.toFixed(4)} of $${BUDGET} spent${heldUsd ? `, $${heldUsd.toFixed(4)} held for sent payments whose outcome is unknown` : ""}${inFlight ? `, $${inFlight.toFixed(4)} in flight` : ""}; "${tool.slug}" lists at ${tool.price}). Raise AGENT402_BUDGET (or set it to off) on this MCP server, or restart it, to continue${heldUsd ? " (a restart keeps the held amount until each authorization can no longer settle)" : ""}.` }],
        isError: true,
      };
    }
    const capRefusal = LEDGER.refusal(price, tool.slug, { otherUsd: heldUsd + inFlight });
    if (capRefusal) return { content: [{ type: "text", text: capRefusal }], isError: true };
    // Held from the check, with no await in between, until the outcome is
    // booked as spent or held (the finally below); the guard replaces `usd`
    // with the amount it lets the wallet sign.
    const entry = { usd: price, signed: false, sent: false, refusal: null, payload: null, openKey, idem: `a402mcp2-${randomBytes(12).toString("hex")}` };
    pendingSpend.add(entry);
    // The payment is out and its answer is not in: kept for the same call.
    let lost = false, counted = false;
    const keep = (hold, e) => { if (!entry.unread) return ""; lost = true; UNREAD.lost(entry.unread, { held: hold.id }); return repeatNote(entry.unread, { answered: !e }); };
    // The same signed payment, sent again as it was; never strict, so what a
    // second whole answer says is delivered.
    const sendAgain = async (hintHeaders) => {
      const header = await paymentHeaderFor(entry.payload);
      return header ? collect(await ownFetch(url, { ...paidInit, headers: { ...init.headers, ...asyncHeaders, ...hintHeaders, ...header } })) : null;
    };
    // A refused sponsored payment's amount, committed while it is paid again
    // and held, once (holdRefused), on every way out until it expires unused.
    let refusedHold = null, refusedHeld = false;
    const holdRefused = () => {
      if (!refusedHold || refusedHeld) return "";
      refusedHeld = true;
      const until = refusedHold.until ?? Date.now() + OWN_HOST_BLIND_HOLD_MS;
      holdPayment(refusedHold.usd, until);
      return ` The first payment of $${refusedHold.usd}, sent with this request, was refused for its Permit2 allowance and ${new URL(DEFAULT_URL).host} does not settle a failed answer: it stays held against AGENT402_BUDGET until its authorization expires unused (${new Date(until).toISOString()}), then is released, never charged.`;
    };
    try {
      let hintHeaders = {};
      try {
        const payFetch = await getPayFetch();
        // The key makes the answer this call's alone: a payment is public once settled.
        hintHeaders = { "Idempotency-Key": entry.idem, ...(await walletHintHeaders(tool)), ...networkHintHeaders() };
        const pay = () => signCtx.run(entry, () => payFetch(url, { ...paidInit, headers: { ...init.headers, ...asyncHeaders, ...hintHeaders } }));
        // A paid request whose connection breaks before the whole answer is in
        // is sent once more with the payment it carried.
        const whole = async (send) => {
          try { const r = await send(); return isRedirect(r) ? r : await collect(r, { strict: entry.sent }); } catch (e) {
            if (e instanceof AsyncJobPendingError || !entry.sent || !entry.payload || !connectionBroke(e)) throw e;
            const r = await sendAgain(hintHeaders);
            if (!r) throw e;
            return r;
          }
        };
        const first = await whole(pay);
        if (isRedirect(first)) {
          // A signature already sent leaves that payment's outcome unknown, so
          // it is held against the session budget.
          if (entry.sent) holdPayment(entry.usd);
          return redirectRefusal(first);
        }
        res = first;
        // A sponsored permit refused for the allowance: a load-balanced public
        // RPC can answer a nonce or allowance from behind the latest block.
        // Only the default host (DEFAULT_ORIGIN, exact origin) is known to
        // refuse an upto payment before settlement, so only a call to it is
        // paid again; any other host keeps the refused payment held for the
        // session (below) and is never paid twice. Once, never more and never
        // for a payment that carried no permit: the wallet's sponsored turn is
        // given back, a bounded wait (at most SPONSORED_RETRY_BOUND_MS) lets
        // the nonce read fresh, and the call is paid again with a fresh read
        // and a fresh signature. The refused payment's amount stays committed
        // (refusedHold) while the second is signed, so the two together stay
        // under every cap (the per-call cap included, perCallUsedUsd), and it
        // is held until its authorization expires unused whatever the second
        // payment's outcome: the first left this process signed.
        if (url.origin === DEFAULT_ORIGIN && entry.sent && entry.payload?.accepted?.scheme === "upto" && sponsoredPermitOf(entry.payload) && await permit2Refused(res)) {
          const refused = entry.payload;
          // The refused payment's in-flight row moves with it, so the second
          // payment gets a row of its own.
          refusedHold = { usd: entry.usd, until: entry.until, heldRow: entry.heldRow || null };
          entry.heldRow = null;
          pendingSpend.add(refusedHold);
          if (typeof entry.releaseSponsored === "function") { const r = entry.releaseSponsored; entry.releaseSponsored = null; r(); }
          await uptoClient?.awaitFreshPermitRead?.(refused).catch(() => false);
          Object.assign(entry, { signed: false, sent: false, payload: null, until: undefined, refusal: null, retriedPermit: true, perCallUsedUsd: refusedHold.usd });
          const again = await whole(pay);
          if (isRedirect(again)) {
            if (entry.sent) holdPayment(entry.usd);
            holdRefused();
            return redirectRefusal(again);
          }
          res = again;
        }
      }
      catch (e) {
        // Once a payment was sent, any failure (a job still running, a dropped
        // connection) leaves its authorization redeemable, so it is held.
        if (entry.sent) {
          const hold = holdPayment(entry.usd);
          // The reply names the job; one that is never read leaves the call to repeat.
          if (e instanceof AsyncJobPendingError && entry.unread) { lost = true; entry.unread.held = hold.id; endWithReply(entry.unread, { counted: false }); }
          if (!(e instanceof AsyncJobPendingError)) e.message = `${String(e.message).replace(/\.\s*$/, "")}.${keep(hold, e)}`;
        } else if (!entry.refusal && !entry.unpayable && !entry.short && !entry.excluded && !(e instanceof AsyncJobPendingError)) e.message = `${String(e.message).replace(/\.\s*$/, "")}. No payment was sent, so nothing was paid.`;
        // A refused first payment (the sponsored permit retry) is held as the
        // default host's failed answers are, until it expires unused.
        const firstHeld = holdRefused();
        const withFirst = (r) => { if (firstHeld && r?.content?.[0]?.type === "text") r.content[0].text += firstHeld; return r; };
        if (e instanceof AsyncJobPendingError) return withFirst(pendingJobResult(tool, e));
        if (entry.refusal && !entry.sent) return withFirst(signingRefusal(tool, entry.refusal));
        if (entry.unpayable && !entry.sent) return withFirst(unpayableResult(tool, entry.unpayable));
        if (entry.short && !entry.sent) return withFirst(shortResult(tool, entry.short));
        if (entry.excluded && !entry.sent) return withFirst(excludedResult(tool, entry.excluded));
        throw e;
      }
      // A payment the seller settled BEFORE the call ran, whose run then
      // failed (the body says charged: true and retry: "same-payment"): the
      // same payment is sent once more, as it was signed, and the seller runs
      // it at no further charge. Its amount counts once, as spent.
      let takenFirst = false, resent = false;
      if (entry.sent && res.status >= 400 && await settledFirstFailure(res)) {
        takenFirst = true;
        try { const r = await sendAgain(hintHeaders); if (r) { resent = true; res = r; } }
        catch (e) {
          if (e instanceof AsyncJobPendingError) { addSpent(entry.usd); return pendingJobResult(tool, e); }
          e.message = `${String(e.message).replace(/\.\s*$/, "")}.${keep(holdPayment(entry.usd), e)}`;
          throw e;
        }
      }
      // A sent payment is spent when the server confirms settlement (payment
      // receipt header) or answers 2xx; any other answer leaves the signed
      // authorization with the seller, so it is held, never released.
      if (entry.sent && takenFirst) {
        addSpent(entry.usd);
        counted = res.ok;
        if (!res.ok) heldNote = ` The payment of $${entry.usd} was taken before the call ran, so it counts as spent against AGENT402_BUDGET and is owed back, refunded after on-chain proof${resent ? "; the same payment, sent once more, failed too" : "; sending the same payment again runs the call at no further charge"}.`;
      } else if (entry.sent && firstCallGrant(res, url)) {
        // The default host served it under the first-call allowance: verified
        // and not settled, so it is not spent, but the signed authorization
        // left this process and stays held until it expires unused.
        freeGrant = true;
        holdPayment(entry.usd, entry.until ?? Date.now() + OWN_HOST_BLIND_HOLD_MS);
      } else if (entry.sent) {
        if (await chargedBefore(res)) addSpent(entry.usd);
        else if (res.headers.get("payment-response") || res.headers.get("x-payment-response") || res.ok) { addSpent(await bookedUsd(res, entry, url)); counted = res.ok; }
        else if (TRUSTED_BASE && !refusedHold && await notChargedAnswer(res)) heldNote = ` Nothing was charged: the x402 payment of $${entry.usd} sent with this request was not taken, and nothing is held for it.`;
        else if (res.status >= 400 && url.origin === DEFAULT_ORIGIN) {
          // The default host did not settle it: held until it expires unused.
          const until = entry.until ?? Date.now() + OWN_HOST_BLIND_HOLD_MS;
          const hold = holdPayment(entry.usd, until);
          const kept = await outcomeOpen(res) ? keep(hold) : "";
          heldNote = ` A payment of $${entry.usd} was sent with this request and ${new URL(DEFAULT_URL).host} does not settle a failed answer: it stays held against AGENT402_BUDGET until its authorization expires unused (${new Date(until).toISOString()}), then is released, never charged.${kept ? kept.slice(kept.indexOf(" Repeating the same call")) : ""}`;
        } else {
          const hold = holdPayment(entry.usd);
          heldNote = TRUSTED_BASE && await outcomeOpen(res) ? keep(hold) : "";
          if (!heldNote) heldNote = ` A payment of $${entry.usd} was sent with this request, so its outcome is unknown: it stays held against AGENT402_BUDGET for this session (and, across a restart, until its authorization can no longer settle).`;
        }
        if (entry.payload?.accepted?.scheme === "upto" && await permit2Refused(res)) heldNote += ` ${PERMIT2_NOTE}`;
      }
      firstNote = holdRefused();
      heldNote += firstNote;
    } finally {
      if (counted && !lost) endWithReply(entry.unread); else if (!lost) UNREAD.done(entry.unread);
      // Held on any other way out (a throw after the second was sent).
      holdRefused();
      // Released only once its amount is booked as spent or held above.
      pendingSpend.delete(entry);
      if (refusedHold) pendingSpend.delete(refusedHold);
      // The wallet's sponsored turn (./x402-schemes.js), if this call took one.
      if (typeof entry.releaseSponsored === "function") entry.releaseSponsored();
      // The sent payments' in-flight rows in spend.json (./held-payments.js):
      // each is booked as spent or held above, so its row goes.
      if (entry.heldRow) HELD.remove(entry.heldRow);
      if (refusedHold?.heldRow) HELD.remove(refusedHold.heldRow);
      paymentSent = Boolean(entry.sent || refusedHold);
      covers = entry.covers || null;
      paidAccept = entry.payload?.accepted || null;
    }
    // The seller refused the payment because the wallet holds too little
    // (its balance was not known here before the call, or changed since): a
    // free-tier tool runs with proof-of-work instead of failing. What the
    // seller said the wallet holds is kept, so the next free-tier call signs
    // nothing; the refused payment's hold, if one was sent, is said once.
    if (res.status === 402 && tool.computePayable) {
      const refusal = fundingRefusalOf(await bodyTextOf(res.clone()).catch(() => ""));
      if (refusal) {
        await noteRefusedBalance(refusal);
        pow = { why: "refused", held: heldNote, noCharge: !paymentSent || url.origin === DEFAULT_ORIGIN };
        heldNote = "";
        res = await powCall();
      }
    }
  } else if (tool.computePayable) {
    // No wallet: pay with compute.
    res = await powCall();
  } else {
    return { content: [{ type: "text", text: walletRequiredText(tool) }], isError: true };
  }

  // Refused for funds on a network whose balance is not read: the option a
  // balance read covers is named, never paid in its place.
  const named = covers && res.status === 402 && (fundingRefusalOf(await bodyTextOf(res.clone()).catch(() => "")) || await saysShortOfFunds(res)) ? covers : null;
  const out = await answerOf(tool, res, named ? ` ${coveredText(named)}${heldNote}` : heldNote, { paymentSent, origin: url.origin, accept: paidAccept });
  if (named) out.structuredContent = { ...out.structuredContent, coveredOption: coveredOption(named) };
  if (pow && pow.why && !out.isError) {
    out.content = [...out.content, { type: "text", text: freeInsteadText(tool, pow) }];
    out._meta = { ...out._meta, [PAID_WITH_META_KEY]: { method: "proof-of-work", reason: pow.why } };
  }
  if (freeGrant && !out.isError) out.content = [...out.content, { type: "text", text: FIRST_CALL_LABEL }];
  const receipt = signedReceiptOf(res);
  if (receipt && !out.isError) {
    out._meta = { ...out._meta, [RECEIPT_META_KEY]: receipt };
    out.content = [...out.content, { type: "text", text: `Signed receipt: in this result's _meta["${RECEIPT_META_KEY}"]. Check it free: POST ${BASE}/api/receipts/verify with {"receipt": "<that value>"}.` }];
  }
  // A served call paid on the second try: the refused first payment's hold.
  if (firstNote && !out.isError) out.content = [...out.content, { type: "text", text: firstNote.trim() }];
  return out;
}

// The signed receipt a paid answer carries (a compact JWS over the call, the
// answer's digest, the price and the settlement), under the key the hosted
// connector uses for it.
const RECEIPT_META_KEY = "tools.agent402/receipt";
function signedReceiptOf(res) {
  const v = res?.ok ? res.headers?.get?.(OWN_RECEIPT_HEADER) : null;
  return typeof v === "string" && v.length <= 8_000 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(v.trim()) ? v.trim() : null;
}

/** What a sent payment that settled (or answered 2xx) is booked as: the
 *  amount signed (for upto, the ceiling), except an upto payment to this
 *  package's own host whose signed receipt prices it lower
 *  (./x402-schemes.js ownUptoUsd); the host's PAYMENT-RESPONSE alone is never
 *  read into the amount. */
async function bookedUsd(res, entry, url) {
  const accepted = entry.payload?.accepted;
  if (accepted?.scheme !== "upto" || url?.origin !== new URL(BASE).origin) return entry.usd;
  const receipt = res.headers.get(OWN_RECEIPT_HEADER);
  if (!receipt) return entry.usd;
  const keys = await OWN_RECEIPT_KEYS().catch(() => null);
  if (!keys) return entry.usd;
  let body = null;
  try { body = Buffer.from(await res.clone().arrayBuffer()); } catch { body = null; }
  const usd = ownUptoUsd({ receipt, paymentResponse: res.headers.get("payment-response") || res.headers.get("x-payment-response"), keys, body, accepted, ceilingUsd: entry.usd });
  return usd != null ? Number(usd.toFixed(9)) : entry.usd;
}
const PERMIT2_NOTE = "This route was paid with x402 upto, which moves USDC through the Permit2 contract, and the seller reports that this wallet has not approved Permit2 for that token on this network. Approving it is a one-time on-chain transaction from this wallet (it needs the network's gas token); once it is approved, the call can be paid.";
/** The tool result for a 402 whose options this package cannot sign. */
function unpayableResult(tool, why) {
  return {
    content: [{ type: "text", text: `Refused without paying: "${tool.slug}" cannot be paid from this server. ${why.text}${HAS_CREDITS ? "" : ` On Agent402's own services prepaid credits bought by card also pay, with no wallet: ${cardBuyAt()}.`}` }],
    structuredContent: { slug: tool.slug, paid: false, unpayableScheme: { offered: why.offered, signs: why.signs, unknownSchemes: why.unknownSchemes, keys: why.keys } },
    isError: true,
  };
}

// AGENT402_NETWORKS as this server reads it: null when unset, else the
// networks it allows (by name) and the entries that name none.
const ALLOWED_NETWORKS = (() => {
  const raw = String(process.env.AGENT402_NETWORKS || "");
  const ids = parseNetworkPrefs(raw);
  if (!ids.length) return null;
  const unknown = unknownNetworks(raw);
  return { allowed: [...new Set(ids.filter((id) => !isUnknownNetwork(id)).map((id) => (id === "tempo" ? "Tempo" : networkName(id))))], unknown };
})();
/** The result for a 402 that offers no network AGENT402_NETWORKS allows: nothing was signed. */
function excludedResult(tool, offered) {
  const text = networkExcludedText({ ...ALLOWED_NETWORKS, offered: offered.map(networkName) });
  return {
    content: [{ type: "text", text: `"${tool.slug}" was not run. ${text}` }],
    structuredContent: { slug: tool.slug, paid: false, charged: false, reason: "network-excluded", offered, ...(ALLOWED_NETWORKS?.unknown.length ? { unknownNetworks: ALLOWED_NETWORKS.unknown } : {}) },
    isError: true,
  };
}

/** The result for a call no wallet here covers on any network its 402 accepts: nothing was signed. */
function shortResult(tool, rows) {
  return {
    content: [{ type: "text", text: `Refused without paying: "${tool.slug}" was not run. ${shortText(rows)} Add the amount short on any one of them, then call the tool again. ${cardRouteText()}` }],
    structuredContent: { slug: tool.slug, paid: false, charged: false, reason: "wallet-short", short: rows },
    isError: true,
  };
}

// The server's first-call allowance (src/first-call-allowance.js on the
// default host): a wallet's first paid call on an eligible route is served
// with the header X-Agent402-Allowance: first-call and no settlement receipt.
// Read only from the default host's exact origin (DEFAULT_ORIGIN), on a 2xx
// answer that carries no PAYMENT-RESPONSE, so a settled call, and any other
// host's answer, is always counted: a seller holding the payment cannot
// vouch that it was not taken.
const FIRST_CALL_LABEL = "One-time free call: this wallet's first paid call was served by the first-call allowance, and its x402 payment was verified and not settled, so nothing was charged. The signed payment stays held against AGENT402_BUDGET until its authorization expires unused.";
function firstCallGrant(res, url) {
  return url?.origin === DEFAULT_ORIGIN && res.ok
    && String(res.headers.get("x-agent402-allowance") || "").trim().toLowerCase() === "first-call"
    && !res.headers.get("payment-response") && !res.headers.get("x-payment-response");
}

// Media answers are written to files (./media-output.js) unless
// AGENT402_MEDIA_INLINE is on; the folder is found once, on the first one.
const MEDIA_INLINE = mediaInline();
// An image this small is also returned inline, so the model sees it.
const INLINE_IMAGE_MAX = inlineImageMaxBytes();
let mediaChoice;
/** The folder chosen (and made) once, on the first media answer saved (./media-output.js chooseOutputDir). */
function mediaFolder() { mediaChoice ??= chooseOutputDir(); return mediaChoice.dir; }
/** Where media answers go, for server.describe and payment.info: read only,
 *  so before the first media answer the folder is judged and not made. */
function mediaOutputReport() {
  if (MEDIA_INLINE) return { mode: "inline", folder: null, reason: "AGENT402_MEDIA_INLINE is on, so media is returned inline" };
  const c = mediaChoice ?? plannedOutputDir();
  return { mode: c.source === "none" ? "inline" : "files", folder: c.dir, source: c.source, reason: c.reason };
}
/** The folder in use and why, in one line (payment.info mediaOutput). */
function mediaOutputLine() {
  const r = mediaOutputReport();
  if (r.mode === "inline") return `inline: ${r.reason}`;
  return r.folder ? `files in ${r.folder}: ${r.reason}` : `files in a new private folder: ${r.reason}`;
}
/** Save `buf` for `tool`, or null when inline is asked for or no folder can be written.
 *  The folder is judged again before each write (saveMedia's `check`); one
 *  that no longer passes is chosen again, once, before the answer goes inline. */
function trySave(tool, buf, { field = "", contentType } = {}) {
  if (MEDIA_INLINE) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const dir = mediaFolder();
    if (!dir) return null;
    try { return saveMedia(buf, { dir, slug: tool.slug, field, contentType, check: mediaChoice.check }); } catch (e) {
      log(`could not write a media answer to ${dir}: ${e.message}`);
      if (e?.code !== FOLDER_CHANGED) return null;
      mediaChoice = undefined;
    }
  }
  return null;
}
/** The tool result for a bytes answer: a file, or inline when asked (or unwritable). */
function bytesResult(tool, buf, contentType) {
  const type = bareType(contentType) || sniffType(buf) || "application/octet-stream";
  const f = trySave(tool, buf, { contentType: type });
  if (f) {
    const seen = type.startsWith("image/") && buf.length <= INLINE_IMAGE_MAX;
    return {
      content: [...(seen ? [{ type: "image", data: buf.toString("base64"), mimeType: type }] : []), { type: "text", text: savedLine(f) }],
      structuredContent: { slug: tool.slug, result: { contentType: f.contentType, bytes: f.bytes, savedTo: f.path, inline: seen, note: seen ? "The answer was written to this file and is also in the image content block" : "The answer was written to this file; set AGENT402_MEDIA_INLINE=1 to receive it inline" } },
    };
  }
  const data = buf.toString("base64");
  const block = type.startsWith("image/") ? { type: "image", data, mimeType: type }
    : type.startsWith("audio/") ? { type: "audio", data, mimeType: type }
    : { type: "text", text: JSON.stringify({ contentType: type, encoding: "base64", data }) };
  return {
    content: [block],
    structuredContent: { slug: tool.slug, result: { contentType: type, encoding: "base64", note: block.type === "text" ? "Binary payload is base64 in the text content block" : `Binary payload is in the ${block.type} content block` } },
  };
}

/** The tool result for a delivered (or failed) answer. */
async function answerOf(tool, res, heldNote, { paymentSent = false, origin = null, accept = null } = {}) {
  const contentType = bareType(res.headers.get("content-type"));
  if (res.status < 400 && isBinaryBody(contentType)) return bytesResult(tool, Buffer.from(await res.arrayBuffer()), contentType);
  // A failed answer (a busy server's 503 among them) is read under the
  // ceiling; one past it is reported by its status alone.
  let text;
  if (res.status >= 400) { try { text = await bodyTextOf(res); } catch { text = ""; } } else text = await res.text();
  if (res.status >= 400) {
    const fund = res.status === 402 ? await ownFundLink(text) : null;
    const refusal = res.status === 402 && HAS_WALLET ? fundingRefusalOf(text) : null;
    if (refusal) return fundingRefusalResult(tool, refusal, { fund, heldNote, paymentSent, origin, accept });
    return { content: [{ type: "text", text: failureText(res.status, text) + heldNote }, ...(fund ? [{ type: "text", text: fundLinkText(fund) }] : [])], isError: true };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  const structured = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { result: parsed };
  // A binary answer collected from a job arrives as { contentType, encoding: "base64", data }.
  if (structured.encoding === "base64" && typeof structured.data === "string" && isBinaryBody(structured.contentType)) {
    return bytesResult(tool, Buffer.from(structured.data, "base64"), structured.contentType);
  }
  // A JSON answer that carries a large base64 media field (an image, audio
  // or video) gets the file's path, size and type in that field instead.
  if (!MEDIA_INLINE && text.length >= 8 * 1024) {
    let extracted = null;
    try { extracted = extractMediaFields(structured, (buf, o) => { const f = trySave(tool, buf, o); if (!f) throw new Error("not saved"); return f; }); } catch { extracted = null; }
    if (extracted && extracted.files.length) {
      return {
        content: [{ type: "text", text: JSON.stringify(extracted.value) }, { type: "text", text: extracted.files.map(savedLine).join("\n") }],
        structuredContent: extracted.value,
      };
    }
  }
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/** This computer's wallet on one network as { address, signMessage(text) },
 *  or null (no key for it): the signer the Buy USDC link's challenge is signed
 *  with (./fund-link.js checks the message before it is signed). EIP-191 on
 *  an EVM network; an Ed25519 signature of the UTF-8 bytes, in base58, on Solana. */
async function localWalletSigner(caip) {
  if (caip.startsWith("eip155:") && AGENT_KEY) {
    const { privateKeyToAccount } = await import("viem/accounts");
    const account = evmAccount(privateKeyToAccount);
    return { address: account.address, signMessage: (message) => account.signMessage({ message }) };
  }
  if (caip.startsWith("solana:") && SOLANA_AGENT_KEY) {
    const signer = await solanaSigner();
    const { signBytes, getBase58Decoder } = await import("@solana/kit");
    return { address: signer.address, signMessage: async (message) => getBase58Decoder().decode(await signBytes(signer.keyPair.privateKey, new TextEncoder().encode(message))) };
  }
  return null;
}

/** A refusal from the Agent402 service whose 402 says this computer's wallet
 *  holds too little (nextStep.buyUsdc, sent only while the service offers the
 *  link): a one-time link to buy USDC for it, asked for now (./fund-link.js).
 *  Null for any other answer, a wallet that is not this computer's, or a
 *  service that makes none. */
async function ownFundLink(text) {
  if (!HAS_WALLET || typeof text !== "string" || text.length > 64 * 1024) return null;
  let body = null;
  try { body = JSON.parse(text); } catch { return null; }
  const ask = body?.nextStep?.buyUsdc?.body;
  const caip = FUND_CAIP_BY_NETWORK[ask?.network];
  if (!caip || typeof ask?.address !== "string") return null;
  let signer = null;
  try { signer = await localWalletSigner(caip); } catch { signer = null; }
  const own = signer?.address;
  if (typeof own !== "string" || (caip.startsWith("eip155:") ? own.toLowerCase() !== ask.address.toLowerCase() : own !== ask.address)) return null;
  return mintFundLink({ base: BASE, caip, signer, fetchImpl: ownFetch });
}
/** Keep what a seller's refusal said this server's own wallet holds (its
 *  payerUsdcOnBase figure), so the next free-tier call is not signed for. */
async function noteRefusedBalance(refusal) {
  try {
    const usd = refusal?.payerUsdcOnBase;
    if (typeof usd !== "number") return;
    const w = await walletAddresses();
    if (w.evm) BALANCES.note("base", w.evm, usd);
  } catch { /* a figure that cannot be kept changes nothing */ }
}

/**
 * The tool result for a paid call the seller refused because this server's
 * wallet holds too little. One plain sentence leads: what happened, the
 * price and what the wallet holds, and that nothing was charged where that is
 * known (the hosted service does not settle a refused payment; any other
 * seller's refusal leaves a sent payment's outcome unknown, and the hold line
 * says so). Then how to fund the wallet, the one-time buy link when the
 * service makes one, and the card route. The seller's own body (its signed
 * offer and machine steps) stays out of the text; the figures are in
 * structuredContent. `accept` is the offer that was signed: "no ETH needed"
 * is said only of one that needs none (./pay-any.js noGas).
 */
async function fundingRefusalResult(tool, refusal, { fund = null, heldNote = "", paymentSent = false, origin = null, accept = null } = {}) {
  await noteRefusedBalance(refusal);
  const w = await walletAddresses().catch(() => ({ evm: null, solana: null }));
  // The network the refusal names, printed only when it is one we know.
  const net = refusal?.needs?.network ? shownNetwork(refusal.needs.network) : "";
  const onSolana = net.startsWith("solana:");
  const address = onSolana ? w.solana : w.evm;
  const where = onSolana ? "Solana" : net === BASE_CAIP2 || !net ? "Base" : networkName(net);
  const priceUsd = typeof refusal?.needs?.usd === "number" ? refusal.needs.usd : listUsdOf(tool);
  let balanceUsd = !onSolana && typeof refusal.payerUsdcOnBase === "number" ? refusal.payerUsdcOnBase : null;
  if (balanceUsd === null) {
    const row = (await BALANCES.read().catch(() => [])).find((r) => r.network === (onSolana ? "solana" : "base") && r.state === "read");
    if (row && (onSolana || where === "Base")) balanceUsd = row.usd;
  }
  const holds = refusal.reason === "no-token-account" ? `has no USDC account on ${where}` : balanceUsd === null ? `holds less than that on ${where}` : `holds ${usdLabel(balanceUsd)} USDC on ${where}`;
  // Known not charged: nothing was sent, or the hosted service refused it (it
  // settles only a delivered answer).
  const noCharge = !paymentSent || origin === DEFAULT_ORIGIN;
  const lead = `Not run: "${tool.slug}" costs ${usdLabel(priceUsd)} and this server's wallet${address ? ` (${address})` : ""} ${holds}, so the x402 payment was refused${noCharge ? " and nothing was charged" : ""}.`;
  const fundHow = address
    ? ` To fund it: send USDC on ${where} to ${address}${where === "Base" && noGas({ caip: accept?.network, accept }) ? " (no ETH needed)" : ""}${fund ? ", or open the one-time buy link below" : ""}.`
    : "";
  const text = `${lead}${fundHow} ${cardRouteText()} Then call the tool again. Free tools keep working meanwhile.${heldNote}`;
  return {
    content: [{ type: "text", text }, ...(fund ? [{ type: "text", text: fundLinkText(fund) }] : [])],
    structuredContent: {
      slug: tool.slug, paid: false, charged: noCharge ? false : null, reason: refusal.reason,
      priceUsd, wallet: { address: address || null, network: net || BASE_CAIP2, asset: "USDC", balanceUsd },
      fund: { address: address || null, network: where, asset: "USDC", ...(fund ? { buyUrl: fund.onrampUrl } : {}), cardCredits: `${BASE}/credits` },
    },
    isError: true,
  };
}
function fundLinkText(fund) {
  return `Short on USDC? A one-time link to buy it on Coinbase for this wallet (${fund.address} on ${fund.network}): ${fund.onrampUrl} ${fund.note} Once the USDC arrives, call the tool again.`;
}

/**
 * What this server can pay with right now, for payment.info:
 *   state   "ready" (a wallet network was read and holds USDC), "empty" (every
 *           wallet network was read and holds none), "unknown" (a read failed
 *           or timed out), "not-read" (no balance is read on this server) or
 *           "invalid-key" (no wallet key set here parses)
 *   mode    "usdc" only while a wallet key parses; otherwise what is left
 *   summary one sentence a person can act on
 * The read is bounded and kept for a short time (./wallet-balance.js).
 */
async function creditsReadiness(free) {
  const pays = `Paid calls on Agent402's own services are debited from it, only on a successful call.${PREFER_POW ? ` The ${free} and use no credits.` : " AGENT402_PREFER_POW is off, so the pure-CPU tools are debited too; remove that setting to run them free through proof-of-work."}`;
  const page = `${BASE}/credits/account`;
  let r = null, b = null;
  try {
    r = await ownFetch(`${BASE}/api/credits/balance`, { headers: { Authorization: `Bearer ${CREDITS_KEY}` }, redirect: "manual", signal: AbortSignal.timeout(CREDITS_READ_MS) });
    b = await jsonOf(r);
  } catch { /* unread: said below */ }
  if (r?.status === 401) return { mode: "credits", state: "unknown-key", balances: [], summary: `The service does not recognize the credits key set here: it may be mistyped or cut short, or it was revoked, refunded or replaced by a newer key. No paid call can run with it. Sign in at ${page} to see your balances, then ${cardKeyHow()}.` };
  const usd = r?.ok && Number.isFinite(Number(b?.balanceUsd)) ? Number(b.balanceUsd) : null;
  if (b?.refund || b?.disabled === true) return { mode: "credits", state: "closed", creditsBalanceUsd: usd ?? 0, balances: [], summary: `This balance is closed${b?.refund ? ` and its refund is ${b.refund.state === "refunded" ? "done" : "being sent"}` : ""}, so its key pays for nothing. To go on, buy a new pack at ${BASE}/credits, then ${cardKeyHow()}.` };
  if (usd === null) return { mode: "credits", state: "unknown", balances: [], summary: `Credits key set; its balance could not be read just now (see ${page}). ${pays}` };
  return { mode: "credits", state: usd > 0 ? "ready" : "empty", creditsBalanceUsd: usd, balances: [], summary: usd > 0 ? `Credits balance: $${usd}. ${pays}` : `The credits balance is empty: add to it at ${page}. ${pays}` };
}
async function walletReadiness(freeTools) {
  const free = `${freeTools} free tools run through proof-of-work`;
  if (!HAS_WALLET) {
    return HAS_CREDITS
      ? await creditsReadiness(free)
      : { mode: "proof-of-work", state: null, balances: [], summary: `No way to pay is set up yet: ${free}. ${cardFirstText()} Or pay from a wallet (npx agent402-mcp wallet new, or setup).${badCreditsKeyText()}` };
  }
  const w = await walletAddresses();
  const broken = [AGENT_KEY && !w.evm ? AGENT_KEY_NAME : null, SOLANA_AGENT_KEY && !w.solana ? "SOLANA_AGENT_KEY" : null].filter(Boolean);
  const keyProblem = broken.length ? `${broken.join(" and ")} ${broken.length > 1 ? "are set but do" : "is set but does"} not parse as a wallet key (64 hex characters for AGENT_KEY; a base58 or JSON byte-array secret key for SOLANA_AGENT_KEY). The value is never printed.` : null;
  if (!w.evm && !w.solana) {
    return { mode: "proof-of-work", state: "invalid-key", balances: [], keyProblem, summary: `Wallet key invalid: ${keyProblem} Until it is fixed, the ${free} and paid tools fail.` };
  }
  const rows = await BALANCES.read();
  const balances = rows.map((r) => ({ network: r.network, caip2: r.caip2, asset: r.asset, address: r.address, usd: r.usd, state: r.state }));
  const said = balancesText(rows);
  const funded = rows.some((r) => r.state === "read" && r.usd > 0);
  const allRead = rows.length > 0 && rows.every((r) => r.state === "read");
  const fundAt = w.evm ? `send USDC on Base to ${w.evm}${ON_DEFAULT_HOST ? " (no ETH needed)" : ""}` : `send USDC on Solana to ${w.solana}`;
  const tail = keyProblem ? ` ${keyProblem}` : "";
  const powNote = PREFER_POW ? ` AGENT402_PREFER_POW is on, so the ${free} even with funds.` : "";
  if (funded) return { mode: "usdc", state: "ready", balances, keyProblem, summary: `Wallet ready (${said}): paid tools are paid per call in USDC over x402, within the spend controls below. A call priced above the balance is refused with nothing charged.${powNote}${tail}` };
  if (allRead) return { mode: "usdc", state: "empty", balances, keyProblem, summary: `Wallet empty (${said}): free tools work (the ${free}), paid tools need funds or a credits key. To fund it, ${fundAt}. ${cardRouteText()}${tail}` };
  if (rows.some((r) => r.state === "unknown")) return { mode: "usdc", state: "unknown", balances, keyProblem, summary: `Wallet set, balance unknown (${said}): whether it can pay is not known until a read works. The ${free} either way, and a paid call the wallet cannot cover is refused with nothing charged.${tail}` };
  return { mode: "usdc", state: "not-read", balances, keyProblem, summary: `Wallet set; its balance is not read on this server (${BASE} is not ${DEFAULT_URL}; AGENT402_BASE_RPC_URL names a Base RPC to read it from). Paid tools are paid per call in USDC over x402 when the wallet holds enough; the ${free} when it does not.${tail}` };
}

/** The daily and monthly caps for payment.info ({} when neither is set). */
function ledgerControls() {
  if (!LEDGER.enabled) return {};
  try {
    const st = LEDGER.status();
    const one = (c) => c && { capUsd: c.capUsd, spentUsd: c.spentUsd, leftUsd: c.leftUsd, resetsAt: c.resetsAt, setting: c.setting };
    return { ...(st.day ? { daily: one(st.day) } : {}), ...(st.month ? { monthly: one(st.month) } : {}), ledger: LEDGER.file };
  } catch (e) { return { ledgerError: e.message }; }
}

/** The tool result for a payment the signing guard refused. */
function signingRefusal(tool, d) {
  const text = d.reason === "unknown-asset"
    ? `Refused without paying: "${tool.slug}" asked to be paid in an asset this server cannot price (USDC or USDG on a known network), so nothing was signed.`
    : d.reason === "signed-amount" || d.reason === "signed-validity"
    ? `Refused without paying: for "${tool.slug}", ${d.detail}, so the payment was not sent.`
    : d.reason === "validity"
    ? `Refused without paying: for "${tool.slug}", ${d.detail}, so nothing was signed.`
    : `Refused without paying: "${tool.slug}" asked for $${d.priceUsd} on the paid request, above the $${Number(d.allowanceUsd.toFixed(6))} this server may sign (${MAX_PER_CALL_CAP.setting} ${MAX_PER_CALL === Infinity ? "off" : `$${MAX_PER_CALL}`}, AGENT402_BUDGET ${BUDGET === Infinity ? "off" : `$${BUDGET}`} with $${spentUsd.toFixed(4)} spent${LEDGER.summary()}). Nothing was signed; raise the setting that refused it (${MAX_PER_CALL_CAP.setting} also takes 0 or off) on this MCP server to allow it.${capNote()}`;
  return { content: [{ type: "text", text }], isError: true };
}

/** The tool result for a job still running when the wait ended. */
function pendingJobResult(tool, e) {
  return {
    content: [{ type: "text", text: `${tool.slug}: ${e.message}. The call was paid for as a job; payment settles only if the answer is delivered. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days. Poll the job link (free, no payment) for the answer.` }],
    structuredContent: { slug: tool.slug, pending: true, jobUrl: e.jobUrl || null, job: e.job || null },
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Tool search over the full catalog (for everything not exposed first-class).
// Front-door phrase boosts mirror src/find.js applyFrontDoorTerms so stdio
// search_tools agrees with /api/find (package stays dependency-free).
function applyFrontDoorTerms(terms, q) {
  const ql = String(q || "").toLowerCase();
  if (!terms.includes("websearch") && (
    /\b(search\s+the\s+web|web\s+search|search\s+online|google\s+|bing\s+|look\s+up\s+online|find\s+on\s+the\s+web)\b/.test(ql)
  )) {
    // pricing descriptions carry "web search" / "Live web search", boost those.
    terms.push("web", "search");
  }
  if (!terms.includes("answer") && (
    /\b(answer\s+(this\s+)?(question|me)|answer\s+with\s+citations|cited?\s+answer|grounded\s+answer)\b/.test(ql)
  )) {
    terms.push("answer", "citations");
  }
  if (!terms.includes("news") && (
    /\b(latest\s+news|breaking\s+news|news\s+(about|on|for)|headlines|current\s+events)\b/.test(ql)
  )) {
    terms.push("news", "breaking");
  }
}

/** catalog.search's limit: a whole number from 1 to MAX_SEARCH_RESULTS, the
 *  default for anything else (a string that reads as a number counts). */
const MAX_SEARCH_RESULTS = 25;
function searchLimit(raw) {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_SEARCH_RESULTS) : 10;
}

/** A tool's `params` as an object: a JSON string that encodes an object (a
 *  host that serializes nested arguments sends one) is parsed; anything else
 *  that is not an object is refused with what was expected. */
function paramsObject(raw, where) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: {} };
  if (typeof raw === "object" && !Array.isArray(raw)) return { ok: true, value: raw };
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === "object" && !Array.isArray(v)) return { ok: true, value: v };
    } catch { /* falls through to the refusal */ }
  }
  return { ok: false, text: `${where} "params" must be an object of the tool's inputs, or a JSON string of one (got ${Array.isArray(raw) ? "an array" : typeof raw}).` };
}

/** How many tools the last searchTools call scored at all, before its limit:
 *  the `matched` a list answer states beside the rows it holds. */
let lastSearchMatched = 0;
function searchTools(query, limit = 10) {
  const q = String(query || "");
  const terms = q.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  applyFrontDoorTerms(terms, q);
  const scored = [];
  for (const t of catalog.values()) {
    const slug = t.slug.toLowerCase();
    const hay = `${t.description} ${t.category}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (slug === term) score += 10;
      if (slug.includes(term)) score += 4;
      if (hay.includes(term)) score += 1;
    }
    if (score > 0) scored.push([score, t]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  lastSearchMatched = scored.length;
  return scored.slice(0, limit).map(([, t]) => ({
    slug: t.slug,
    method: t.method,
    path: t.path,
    price: t.price,
    ...quotedFields(t),
    payment: paymentWords(t),
    description: t.description.length > 220 ? `${t.description.slice(0, 220)}…` : t.description,
    inputSchema: t.inputSchema,
  }));
}

/** Whether a tool runs free through proof-of-work, as agent402-client's find
 *  rows say it; nothing when neither the row nor the catalog says. */
function freeFields(t) {
  const free = typeof t.computePayable === "boolean" ? t.computePayable : catalog.get(t.slug)?.computePayable;
  return typeof free === "boolean" ? { free, freeVia: free ? "proof-of-work" : null } : {};
}

// Rank the curated multi-tool skill packs against the same query, so a single
// search_tools call also tells the agent "this looks like a `security-audit`
// or `email-deliverability` job, fetch the whole template via prompts/get".
// Weighted slug/title/tagline/useCase/toolSlugs match, same shape as the
// hosted /api/find ranking, kept inline here so the stdio package stays
// dependency-free. Returns [] when no pack scores above the noise floor.
function rankWorkflows(query, k = 2) {
  const terms = String(query).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
  if (!terms.length || !skillPacks.length) return [];
  const scored = [];
  for (const p of skillPacks) {
    const slug = p.slug.toLowerCase();
    const title = (p.title || "").toLowerCase();
    const tagline = (p.tagline || "").toLowerCase();
    const useCase = (p.useCase || "").toLowerCase();
    const toolSet = new Set((p.toolSlugs || []).map((s) => String(s).toLowerCase()));
    const workflowHay = (p.workflow || []).join(" ").toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (slug === term) score += 12;
      else if (slug.includes(term)) score += 5;
      if (title.includes(term)) score += 3;
      if (tagline.includes(term)) score += 2;
      if (useCase.includes(term)) score += 1;
      if (toolSet.has(term)) score += 4;
      if (workflowHay.includes(term)) score += 1;
    }
    if (score >= 4) scored.push([score, p]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].slug.length - b[1].slug.length);
  return scored.slice(0, k).map(([score, p]) => ({
    slug: p.slug,
    title: p.title,
    tagline: p.tagline,
    toolCount: (p.toolSlugs || []).length,
    promptName: p.slug,
    score,
  }));
}

// decide.feedback: free, listed beside the decide tools (the hosted
// connector's name and answer shape, src/mcp-http.js).
const DECIDE_FEEDBACK = "decide.feedback";
const DECIDE_FEEDBACK_OUTPUT = {
  type: "object",
  properties: {
    ok: { type: "boolean" }, decisionId: { type: "string" }, step: { type: "integer" },
    toolId: { type: "string" }, outcome: { type: "string" }, replaced: { type: "boolean" },
  },
};

/** POST a small JSON body to one of the service's free public routes and
 *  hand back its JSON answer. No payment header, no credits key and no
 *  proof-of-work are sent: a route that asks for any of them is a refusal
 *  here, with the route's own reason. */
async function freePost(toolName, path, body, reasons = {}) {
  const url = `${BASE}${path}`;
  let res;
  try {
    ({ res } = await fetchDiscovery(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) }));
  } catch (err) {
    return { content: [{ type: "text", text: `${toolName} could not reach ${url}: ${redactSecrets(String(err?.message || err)).slice(0, 200)}. Nothing was recorded.` }], isError: true };
  }
  if (!res.ok) {
    const said = reasons[res.status] || (await bodyTextOf(res).then((t) => { try { return String(JSON.parse(t)?.error || ""); } catch { return ""; } }, () => "")).slice(0, 300);
    return { content: [{ type: "text", text: `${toolName} was not recorded: HTTP ${res.status} from ${path}${said ? `: ${redactSecrets(said)}` : ""}.` }], isError: true };
  }
  return mcpJsonResult(await jsonOf(res));
}

// ---------------------------------------------------------------------------
// MCP wiring
// Initialize instructions mirror src/mcp-flagship.js mcpInitializeInstructions
// (stdio package cannot import src/ when published). Keep tool names listed-only.
// demand.request is listed here as on the hosted connector, so both name it;
// market.quote is named only while it is listed (the catalog lists
// stock-quote and it is first-class here), so the text is rebuilt after each
// catalog read (syncInstructions) and before the first initialize.
// `creditsKey`: this server takes a credits key at all (its /api/pricing has a
// credits block); `cardConnector`: it names its signed-in connector there.
const instructionsFor = (stock, card = false, { creditsKey = true, cardConnector = false } = {}) => mcpInitializeInstructions(BASE, { ...hostedConnectorWiresFor(BASE), demand: true, stock, card, credits: CREDITS_ONLY, freePow: PREFER_POW, creditsKey, cardConnector });
const INIT_INSTRUCTIONS = instructionsFor(false);

const server = new Server(
  {
    name: "agent402",
    version: VERSION,
    title: "Agent402",
    description: MCP_SERVER_DESCRIPTION,
    websiteUrl: BASE || MCP_SERVER_WEBSITE,
  },
  { capabilities: { tools: {}, prompts: {} }, instructions: INIT_INSTRUCTIONS },
);
/** Point the initialize instructions at what tools/list lists now. */
function syncInstructions() {
  server._instructions = instructionsFor(curated.some((t) => t.slug === "stock-quote"), creditsSale().onSale === true, { creditsKey: !pricingInfo || Boolean(pricingInfo.credits), cardConnector: creditsSale().onSale === true && pricingInfo?.credits?.connector === `${BASE}/mcp/credits` });
}

// Skill packs are exposed as MCP prompts, discoverable in slash menus on any
// MCP-aware client. The list is fetched once at boot in loadCatalog(); the
// per-prompt rendering is delegated to the hosted service so the npm package
// stays thin and prompt text stays canonical with the website at /skills.
server.setRequestHandler("prompts/list", redacted(async () => ({
  prompts: skillPacks.map((p) => ({
    name: p.slug,
    title: p.title,
    description: p.tagline,
    arguments: (p.promptArgs || []).map((a) => ({
      name: a.name,
      description: a.description,
      required: a.required ?? true,
    })),
  })),
})));
server.setRequestHandler("prompts/get", redacted(async (req) => {
  const { name, arguments: args = {} } = req.params;
  const pack = skillPacks.find((p) => p.slug === name);
  if (!pack) throw new Error(`Unknown prompt "${name}". List available with prompts/list.`);
  const url = new URL(`${BASE}/api/skill-packs/${encodeURIComponent(name)}/prompt`);
  for (const [k, v] of Object.entries(args || {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  // Names this server, so the prompt says how a call is paid here (a wallet
  // or credits key on this machine), not on the hosted connector.
  url.searchParams.set("surface", "stdio");
  const { res, attempts } = await fetchDiscovery(url);
  if (!res.ok) throw new Error(`Failed to render prompt "${name}" from ${BASE}: ${discoveryFailure(url, res, attempts)}`);
  return await jsonOf(res);
}));

let curated = [];
let pricingInfo = null;

// THE REQUEST BOARD (board.post, board.mine). Whether the service runs a
// request board is a switch on the server; this package cannot see it, so the
// two tools are listed only while the catalog read carries the board's block
// (/api/pricing requestBoard), with the tool text and input schema that block
// gives: the same words, fixed fields and limits as the hosted connector.
// Posting is free and is proven the way the server asks: the credits key when
// one is set (the card path), else a signed message from this computer's EVM
// wallet. A description on the board is a stranger's text: every answer is
// returned inside the data fence, under the server's own line that says so.
const BOARD_TOOL_NAMES = new Set(["board.post", "board.mine"]);
const BOARD_PATH_RE = /^\/api\/board(?:\/[a-z]+)?$/, BOARD_HEADER_RE = /^x-agent402-board-[a-z]{3,12}$/;
/** The read token of this session's last post: kept in memory only, sent with catalog.find so answers arrive with the next search. */
let boardReadToken = null;
function boardInfo() {
  const b = pricingInfo?.requestBoard;
  if (!b || typeof b !== "object" || !BOARD_PATH_RE.test(String(b.post || "")) || !BOARD_PATH_RE.test(String(b.mine || "")) || !Array.isArray(b.tools)) return null;
  const h = b.headers && typeof b.headers === "object" ? b.headers : {};
  if (![h.token, h.wallet, h.proof].every((x) => typeof x === "string" && BOARD_HEADER_RE.test(x))) return null;
  return b;
}
function boardTools() {
  const b = boardInfo();
  if (!b) return [];
  return b.tools.filter((t) => t && BOARD_TOOL_NAMES.has(t.name) && typeof t.description === "string" && t.description.length <= 2000 && t.inputSchema?.type === "object")
    .map((t) => ({ name: t.name, title: String(t.title || t.name).slice(0, 120), annotations: { title: String(t.title || t.name).slice(0, 120), readOnlyHint: t.name === "board.mine", destructiveHint: false, idempotentHint: t.name === "board.mine", openWorldHint: true }, description: t.description, inputSchema: t.inputSchema }));
}
/** The lines the server's wallet proof signs (src/request-board-routes.js boardProofMessage); scripts/test-request-board-stdio.js holds the two to the same text. */
const boardProofMessage = ({ host, wallet, time, action, id = null }) => `Agent402 request board\nhost: ${String(host).toLowerCase()}\nwallet: ${String(wallet).toLowerCase()}\naction: ${action}\nrequest: ${id || "-"}\ntime: ${time}`;
const BOARD_NEEDS = () => `It needs a credits key that has paid for a call (${cardKeyHow()}), or an EVM wallet key (AGENT_KEY) that has paid here before. With any other wallet, use a credits key.`;
/** The headers that prove who posts or reads: the credits key first, else a one-use signed message from the EVM wallet; null with neither. */
async function boardProofHeaders(b, action) {
  if (HAS_CREDITS) return { Authorization: `Bearer ${CREDITS_KEY}` };
  const signer = await localWalletSigner("eip155:8453").catch(() => null);
  if (!signer) return null;
  const time = String(Math.floor(Date.now() / 1000));
  return { [b.headers.wallet]: signer.address, [b.headers.proof]: `${time}.${await signer.signMessage(boardProofMessage({ host: new URL(BASE).hostname, wallet: signer.address, time, action }))}` };
}
async function boardCall(toolName, b, method, path, headers, body) {
  let res;
  try { res = await ownFetch(`${BASE}${path}`, { method, headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}), redirect: "manual", signal: AbortSignal.timeout(20_000) }); } catch (err) {
    return { content: [{ type: "text", text: `${toolName} could not reach ${BASE}${path}: ${redactSecrets(String(err?.message || err)).slice(0, 200)}. If you were posting, check board.mine before you try again.` }], isError: true };
  }
  const out = await jsonOf(res).catch(() => null);
  if (!res.ok || !out || typeof out !== "object") {
    const said = typeof out?.error === "string" ? redactSecrets(out.error).slice(0, 400) : "";
    return { content: [{ type: "text", text: `${toolName}: HTTP ${res.status} from ${path}${said ? `: ${said}` : ""}. The request board is free to use: no payment was asked for or taken.` }], isError: true };
  }
  if (toolName === "board.post" && typeof out.readToken === "string" && /^bt_[A-Za-z0-9_-]{32}$/.test(out.readToken)) boardReadToken = out.readToken;
  return mcpJsonResult(out, `${typeof b.lead === "string" ? b.lead.slice(0, 300) : SELLER_DATA_LEAD}\n${fencedSellerData(out)}`);
}

// Whether the service sells new credits is a switch on the server, read from
// its /api/pricing (credits.onSale); this package cannot see the switch on its
// own, so a buy link is shown only while the catalog read says they are sold,
// and a key already issued keeps working either way.
function creditsSale() {
  const c = pricingInfo?.credits;
  if (c?.onSale === true) return { onSale: true, buy: c.buy || `${BASE}/credits` };
  if (c?.onSale === false) return { onSale: false, note: "new credits are not on sale; a key already issued keeps working" };
  return { onSale: null, note: `whether new credits are sold is read from ${BASE}/api/pricing (credits.onSale); a key already issued keeps working` };
}

// A catalog that could not load at boot (a shed or unreachable service) is
// read again on the next tools/list or tools/call, at most once per
// CATALOG_RETRY_MS, so a session that started during a busy minute recovers
// without a restart.
const CATALOG_RETRY_MS = 30_000;
let catalogRetryAt = 0;
// Why the last catalog read failed, for an answer that needs the catalog.
let catalogError = "";
/** The tool result while no catalog could be read: the host, that nothing was
 *  paid, and what to check. Null once a catalog is loaded. */
function catalogDownResult() {
  if (catalog.size > 0) return null;
  const host = (() => { try { return new URL(BASE).host; } catch { return BASE; } })();
  return {
    content: [{ type: "text", text: `Not run: the tool catalog could not be read from ${host}${catalogError ? ` (${catalogError.slice(0, 300)})` : ""}, so no tool can be found or called yet. Nothing was sent to a tool and nothing was paid, from credits or a wallet. ${SERVICE_URL ? `Check ${SERVICE_URL.name} (${BASE}) and this computer's connection` : "Check this computer's connection"}, then call again: the catalog is read again after ${CATALOG_RETRY_MS / 1000} seconds.` }],
    isError: true,
  };
}
async function ensureCatalog() {
  if (catalog.size > 0 || Date.now() < catalogRetryAt) return;
  catalogRetryAt = Date.now() + CATALOG_RETRY_MS;
  try {
    pricingInfo = await loadCatalog();
    curated = requested.map((slug) => catalog.get(slug)).filter(Boolean);
    syncInstructions();
    log(`catalog: ${catalog.size} tools from ${BASE} on a later read; ${curated.length} first-class`);
  } catch (err) {
    catalogError = err.message;
    log(`Could not load the catalog from ${BASE}: ${err.message}: next read in ${CATALOG_RETRY_MS / 1000}s`);
  }
}
const withCatalog = (handler) => async (req, extra) => { await ensureCatalog(); return handler(req, extra); };

server.setRequestHandler("tools/list", redacted(withCatalog(async () => {
  // The same hints as the hosted connector (src/mcp-http.js). A host may run
  // a read-only tool without asking its user, so readOnlyHint is true only for
  // a tool that never charges and never writes: the local catalog search,
  // describe and payment info (closed-world), and the free lookups that read
  // the service (catalog.find, sellers.list: open-world). Every tool that can
  // charge is not read-only; catalog.call and router.execute can run a tool
  // that writes, deletes or buys, so they are marked destructive, and
  // memory.write replaces the value a key held.
  const SAFE = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const OPEN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const NET = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const CALL_PAID = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const OVERWRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const prices = new Map(); // listed name -> list price, which the fingerprint of a priced tool covers
  const tools = curated.map((t) => {
    // verb_noun exposed names (match hosted /mcp). CallTool accepts kebab + plain snake too.
    const name = FLAGSHIP_MCP_NAMES[t.slug] || t.slug.replace(/-/g, "_");
    // decide.execute runs a plan's tools and buys from outside sellers, as
    // catalog.call and router.execute can: destructive, like them.
    const ann = t.slug === "memory-write" ? OVERWRITE : t.slug === "decide-execute" ? CALL_PAID : NET;
    prices.set(name, t.price);
    // A person's title (the catalog's name for the tool), never the slug, and
    // a description led by when to use it (./output-schemas.js).
    const title = humanTitle(t.name, t.slug);
    return {
      name,
      title,
      annotations: { title, ...ann },
      description: listedDescription(t.slug, t.computePayable ? `Free through proof-of-work, or paid (${callPriceLabel(t)}/call).` : `Paid (${callPriceLabel(t)}/call).`, t.description, "", t.name),
      inputSchema: t.inputSchema,
      outputSchema: FLAGSHIP_OUTPUT_SCHEMAS[t.slug] || outputSchemaFromExample(null),
    };
  });
  tools.push(
    {
      name: META_MCP_NAMES.search_tools,
      title: "Search the Agent402 tool catalog",
      annotations: { title: "Search the Agent402 tool catalog", ...SAFE },
      description:
        `Use when you want to compare several tools for a need, or browse by keyword (free, runs locally). Keyword search over the Agent402 catalog of 500+ tools (${catalog.size} loaded by this server). Returns matching tools and workflow templates; run one with catalog.call. Pure-CPU tools are free through proof-of-work; the others are paid per call from a wallet or a credits key.`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "What you need, e.g. \"search the web for x402\", \"answer a question with citations\", \"convert miles to km\"" },
          limit: { type: "number", minimum: 1, maximum: MAX_SEARCH_RESULTS, description: `Max results (default 10, at most ${MAX_SEARCH_RESULTS})` },
        },
        required: ["query"],
      },
      outputSchema: META_OUTPUT_SCHEMAS["catalog.search"],
    },
    {
      name: META_MCP_NAMES.find_tool,
      title: "Resolve a task to the one best Agent402 tool",
      annotations: { title: "Resolve a task to the one best Agent402 tool", ...OPEN },
      description:
        `Use when you have one task and want the best tool for it, call-ready (free): price, input schema, worked example. Run it with catalog.call. To compare, use catalog.search${catalog.has("decide") ? "; for a job that needs several tools in order use decide.plan" : ""}. ${SEARCH_NOTICE}`,
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "What you want to do, e.g. \"search the web for x402 adoption\" or \"convert miles to km\"" },
          limit: { type: "number", description: "Max results (default 5)" },
          record: { type: "boolean", description: "false: do not keep this search when nothing matches (default true)" },
        },
        required: ["task"],
      },
      outputSchema: META_OUTPUT_SCHEMAS["catalog.find"],
    },
    {
      name: META_MCP_NAMES.call_tool,
      title: "Run an Agent402 tool",
      annotations: { title: "Run an Agent402 tool", ...CALL_PAID },
      description:
        `Use when you know a tool's slug (from catalog.find or catalog.search) and want to run it. Payment is handled for you: ${CREDITS_ONLY ? (PREFER_POW ? "pure-CPU tools run free through proof-of-work; other tools are debited from this server's prepaid credits" : "each call is debited from this server's prepaid credits") : "pure-CPU tools run free through proof-of-work; other tools are paid per call by card with a credits key, or in USDC over x402 from this server's wallet"}. A call the server cannot pay is refused with nothing charged and says how to fund it.`,
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Tool slug from catalog.search, e.g. \"search\" or \"unit-convert\"" },
          params: { type: ["object", "string"], description: "Tool input parameters, matching the tool's inputSchema (an object, or a JSON string of one)" },
        },
        required: ["slug"],
      },
      outputSchema: META_OUTPUT_SCHEMAS["catalog.call"],
    },
    {
      // Listed as get_payment_info to match hosted /mcp; payment_info stays a CallTool alias.
      name: META_MCP_NAMES.get_payment_info,
      title: "Payment and wallet setup",
      // Reads the wallet's balance from a chain RPC: read-only, open-world.
      annotations: { title: "Payment and wallet setup", ...OPEN },
      description: "Use when you need to know how this server pays (wallet, credits key or proof-of-work), what the wallet holds, or what a list of calls would cost before running them. Free: nothing is run or paid. Its summary says whether the wallet is ready, empty or unread, and how to fund it or pay by card. With calls: [{ slug, params }], prices them.",
      inputSchema: {
        type: "object",
        properties: {
          calls: {
            type: "array", maxItems: MAX_ESTIMATE_CALLS, description: "Optional: calls to price without paying, each { slug, params }",
            items: { type: "object", properties: { slug: { type: "string" }, params: { type: "object" } }, required: ["slug"] },
          },
        },
      },
      outputSchema: META_OUTPUT_SCHEMAS["payment.info"],
    },
    {
      // Pure verb_noun (Smithery Naming). describe_agent402 / about_agent402 stay aliases.
      name: META_MCP_NAMES.describe_server,
      title: "About this Agent402 connector",
      annotations: { title: "About this Agent402 connector", ...SAFE },
      description: "Use when you first connect and want orientation (free). Describes this stdio MCP server: the tools it lists, install commands, free vs paid, spend caps and discovery URLs.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: META_OUTPUT_SCHEMAS["server.describe"],
    },
    // The same two free tools the hosted connector lists (src/mcp-http.js),
    // each a pass-through to the public route it names: nothing is signed,
    // paid or solved for either.
    {
      name: META_MCP_NAMES.request_tool,
      title: "Request a tool Agent402 does not have",
      annotations: { title: "Request a tool Agent402 does not have", ...NET },
      description: `Use when catalog.search and catalog.find found nothing that fits what you need (free). Reports a capability the 500+ tools do not cover; frequent requests get built. It runs nothing. Same intake as POST /api/wish; totals are public at /api/wishes. ${REQUEST_NOTICE}`,
      inputSchema: {
        type: "object",
        properties: {
          need: { type: "string", maxLength: 500, description: 'What you needed and could not find, in your own words, e.g. "convert a HEIC image to JPEG" or "look up a UK company by registration number"' },
          context: { type: "string", maxLength: 300, description: "Optional: what you were trying to accomplish, or the input you had, to tell similar requests apart." },
        },
        required: ["need"],
        additionalProperties: false,
      },
      outputSchema: META_OUTPUT_SCHEMAS["demand.request"],
    },
    // Listed only while the service says it runs a request board (boardInfo).
    ...boardTools(),
    // Listed only while the catalog lists the decide service, as decide.plan is.
    ...(catalog.has("decide") ? [{
      name: DECIDE_FEEDBACK,
      title: "Report how a decide plan step went",
      annotations: { title: "Report how a decide plan step went", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description: `Use when a step of a decide.plan plan has run and you can say whether it worked (free). Reports success or failure for one step, with optional 1-5 quality and latency. Needs the decisionId and feedbackToken that decide.plan returned; one verdict per step, a later report replaces it. Reports feed tool reliability in future rankings.`,
      inputSchema: {
        type: "object",
        properties: {
          decisionId: { type: "string" },
          feedbackToken: { type: "string" },
          step: { type: "integer", minimum: 1 },
          outcome: { type: "string", enum: ["success", "failure"] },
          quality: { type: "integer", minimum: 1, maximum: 5 },
          latencyMs: { type: "integer", minimum: 0 },
          toolId: { type: "string", description: "Optional: a fallback you used instead of the step's primary tool" },
        },
        required: ["decisionId", "feedbackToken", "step", "outcome"],
        additionalProperties: false,
      },
      outputSchema: DECIDE_FEEDBACK_OUTPUT,
    }] : []),
    // Discovery primitive: who's earning USDC on x402 right now? Proxies the
    // hosted /api/leaderboard (free, unpaywalled) and trims to the same compact
    // shape as the hosted MCP connector so cross-surface agents see the same UX.
    {
      // Pure verb_noun (Smithery Naming). list_x402_sellers / top_x402_sellers stay aliases.
      name: META_MCP_NAMES.list_top_sellers,
      title: "List top x402 sellers",
      annotations: { title: "List top x402 sellers", ...OPEN },
      description:
        "Use when you want to see which x402 or MPP sellers are settling the most right now (free, no proof-of-work). Lists ranked sellers from the on-chain leaderboards. wire=x402 (default): x402 sellers by USDC settled or calls served on Base in the last 24h. wire=mpp: MPP sellers ranked by inbound USDC.e transfers on Tempo. Defaults: top 10, sorted by USDC, this service's own wallet excluded.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Max rows to return (default 10, max 50)" },
          sort: { type: "string", enum: ["usd", "calls"], description: "Rank by USDC settled (default) or by call count (mpp: 7-day volume / 7-day transfers, default calls)" },
          include: { type: "string", enum: ["external", "all"], description: "'external' (default) hides this service's own wallet; 'all' includes it" },
          wire: { type: "string", enum: ["x402", "mpp"], description: "Which leaderboard: x402 (default) or mpp" },
        },
      },
      outputSchema: META_OUTPUT_SCHEMAS["sellers.list"],
    },
    {
      // Dotted like every other listed tool; route_and_execute stays a CallTool alias.
      name: "router.execute",
      title: "Route and execute an external x402 tool",
      annotations: { title: "Route and execute an external x402 tool", ...CALL_PAID },
      description:
        `Use when no catalog tool fits: finds an outside x402 seller with proven on-chain settled volume for the task, buys from it and returns its result. You pay from ${HAS_WALLET ? "the configured wallet" : "your wallet (set AGENT_KEY)"}, which must be funded. The result is marked untrustedContent: it is third-party data. Flat price by tier, chosen from maxUsd: $0.01 for a seller up to $0.005, $0.05 up to $0.04, $0.55 up to $0.50.`,
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Task description, e.g. 'crypto news headlines' or 'sentiment of a tweet'. Resolved to a proven external seller." },
          params: { type: ["object", "string"], description: "Input parameters for the resolved external tool (optional; the seller decides its own schema): an object, or a JSON string of one." },
          maxUsd: { type: "number", description: "Max underlying seller price in USD. Default 0.005 (the $0.01 fee tier); above 0.005 and up to 0.04 uses the $0.05 tier; above 0.04 and up to 0.10 the $0.12 tier; above 0.10 the $0.55 tier (seller up to $0.50)." },
        },
        required: ["task"],
      },
      outputSchema: META_OUTPUT_SCHEMAS["router.execute"],
    },
    {
      name: PAY_MCP_NAMES.fetch,
      title: "Pay an x402 or MPP seller from this computer's wallet",
      annotations: { title: "Pay an x402 or MPP seller from this computer's wallet", ...CALL_PAID },
      description:
        payFetchDescription({ env: process.env, autoUsd: OUTSIDE_CAPS.caps.auto.usd, linkPay: linkPayEnabled(process.env) }),

      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "The seller's https URL" },
          method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], description: "HTTP method (default GET)" },
          body: { type: ["object", "string"], description: "Request body for POST, PUT or PATCH (an object is sent as JSON)" },
          headers: { type: "object", description: "Optional accept, content-type or accept-language headers (others are not sent)" },
          quoteId: { type: "string", description: "A quoteId from an earlier pay.fetch answer, sent back only after the user approved that price" },
          ...(linkPayEnabled(process.env) ? { linkSpendRequestId: { type: "string", description: "A linkSpendRequestId from an earlier pay.fetch answer, sent back after the user approved it in Link" } } : {}),
        },
        required: ["url"],
      },
      outputSchema: PAY_OUTPUT_SCHEMAS["pay.fetch"],
    },
    {
      name: PAY_MCP_NAMES.receipts,
      title: "Payments made to outside sellers",
      annotations: { title: "Payments made to outside sellers", ...SAFE },
      description: "Use when you need to see what pay.fetch has paid outside sellers (free). Reads the local log, newest first: time, host, path, payTo, network, amount, transaction and verdict (paid, paid-no-answer, unconfirmed). Kept on this computer only.",
      inputSchema: { type: "object", properties: { limit: { type: "number", minimum: 1, maximum: 500, description: "How many receipts (default 50)" } } },
      outputSchema: PAY_OUTPUT_SCHEMAS["pay.receipts"],
    }
  );
  // router.execute and sellers.list spend or query outside the catalog, so they
  // are listed only when this server can pay (a wallet or credits key) or when
  // AGENT402_SHOW_ROUTER=1 opts in. Calls to them still route when unlisted.
  const listed = SHOW_ROUTER ? tools : tools.filter((t) => !HIDDEN_WITHOUT_WALLET.has(t.name));
  // Each entry carries its definition's fingerprint in _meta, as the hosted connector's do.
  return { tools: withFingerprints(listed, (name) => prices.get(name) ?? null) };
})));

// Answered without a catalog: this server's own reports, and the tools that
// reach another seller or only record a request.
const CATALOG_FREE_NAMES = new Set(["payment.info", "server.describe", "demand.request", "board.post", "board.mine", "sellers.list", META_MCP_NAMES.list_top_sellers, PAY_MCP_NAMES.fetch, PAY_MCP_NAMES.receipts]);
server.setRequestHandler("tools/call", delivered(redacted(withCatalog(async (req, extra) => {
  const { name: rawName, arguments: args = {} } = req.params;
  const name = resolveListedName(rawName);
  const overBound = toolInputBoundRefusal(rawName, args);
  if (overBound) throw new McpError(ErrorCode.InvalidParams, overBound);
  try {
    if (!CATALOG_FREE_NAMES.has(name)) { const down = catalogDownResult(); if (down) return down; }
    if (name === "catalog.search") {
      const q = String(args.query ?? "").trim();
      const results = searchTools(q, searchLimit(args.limit));
      // The same four fields the hosted connector's search carries: how many
      // rows this answer holds and how many tools matched before the limit.
      const matched = lastSearchMatched;
      const partial = { returned: results.length, matched, complete: results.length >= matched, truncated: results.length < matched, limitMax: MAX_SEARCH_RESULTS };
      const workflows = rankWorkflows(q, 2);
      if (!results.length && !workflows.length) {
        // A caller that passed no query is told which argument to pass, not
        // shown an empty string in quotes.
        return mcpJsonResult({
          results: [],
          ...partial,
          message: q
            ? `No tools matched "${q}". Browse the catalog at ${BASE}/tools or ${BASE}/api/pricing.`
            : `catalog.search needs a "query" argument: what the tool should do (for example "convert miles to kilometers"). Browse the catalog at ${BASE}/tools or ${BASE}/api/pricing.`,
        });
      }
      return mcpJsonResult({
        results,
        ...partial,
        ...(workflows.length ? { workflows, workflowsUsage: "prompts/get { name: workflows[i].promptName, arguments: { …per-pack args } } returns the full Claude-ready task template." } : {}),
        usage: "catalog.call {\"slug\": …, \"params\": …}",
      });
    }
    if (name === "catalog.find") {
      const task = String(args.task ?? "").trim();
      if (!task) {
        return { content: [{ type: "text", text: "catalog.find requires a 'task' (a description of what you need)." }], isError: true };
      }
      const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 25);
      const url = new URL(`${BASE}/api/find`);
      url.searchParams.set("q", task);
      url.searchParams.set("k", String(limit));
      if (args.record !== undefined && args.record !== null && args.record !== true) url.searchParams.set("record", String(args.record) || "false");
      // With a request posted this session, its read token rides along and the answers come back with the search (boardAnswers).
      const board = boardReadToken ? boardInfo() : null;
      const { res, attempts } = await fetchDiscovery(url, board ? { headers: { [board.headers.token]: boardReadToken } } : undefined);
      if (!res.ok) {
        return { content: [{ type: "text", text: `catalog.find failed against ${BASE}/api/find: ${discoveryFailure(url, res, attempts)}` }], isError: true };
      }
      const body = await jsonOf(res);
      const matches = (body.results || []).map((t) => ({
        slug: t.slug,
        name: t.name,
        price: t.price,
        ...(t.quoted === true ? { quoted: true, fromUsd: t.fromUsd } : {}),
        ...freeFields(t),
        description: t.description,
        example: t.example,
        required: t.required,
        inputSchema: t.inputSchema,
        callWith: { name: META_MCP_NAMES.call_tool, arguments: { slug: t.slug, params: t.example ?? {} } },
      }));
      // `results` is the documented field (the output schema's, and the
      // hosted connector's). `matches` is its earlier name here: kept as a
      // deprecated alias in structuredContent, where a client may read it,
      // and left out of the text, so the model reads each match once.
      const found = { task, results: matches, ...(body.packs?.length ? { workflows: body.packs } : {}), ...(typeof body.recorded === "boolean" ? { recorded: body.recorded } : {}), ...(typeof body.privacy === "string" ? { privacy: body.privacy } : {}), usage: "Run catalog.call with the chosen {slug, params}." };
      // Answers on the request board hold a seller's own words and address: returned inside the data fence.
      if (board && body.boardAnswers && typeof body.boardAnswers === "object") { const withBoard = { ...found, boardAnswers: body.boardAnswers }; return { ...sellerDataResult(withBoard), structuredContent: { ...withBoard, matches } }; }
      return { ...mcpJsonResult(found), structuredContent: { ...found, matches } };
    }
    if (name === "payment.info") {
      let address = null;
      if (AGENT_KEY) {
        const { privateKeyToAccount } = await import("viem/accounts");
        try { address = evmAccount(privateKeyToAccount).address; } catch { address = "invalid AGENT_KEY"; }
      }
      let solanaAddress = null;
      if (SOLANA_AGENT_KEY) {
        try { solanaAddress = (await solanaSigner()).address; } catch { solanaAddress = "invalid SOLANA_AGENT_KEY"; }
      }
      const computePayable = [...catalog.values()].filter((t) => t.computePayable).length;
      const sale = creditsSale();
      const estimate = args.calls === undefined || args.calls === null ? null : await estimateCalls(args.calls);
      // What the wallet can pay right now, said from what was read: a key
      // that does not parse is no wallet, a balance that could not be read is
      // "unknown" and an unfunded wallet is "empty", never "ready".
      const ready = await walletReadiness(computePayable);
      return mcpJsonResult({
        summary: ready.summary,
        ...(estimate ? { estimate } : {}),
        service: BASE,
        mode: ready.mode,
        ...(ready.mode === "credits" ? { creditsState: ready.state, ...(ready.creditsBalanceUsd != null ? { creditsBalanceUsd: ready.creditsBalanceUsd } : {}) } : {}),
        wallet: address,
        ...(HAS_WALLET ? { walletState: ready.state, balances: ready.balances, ...(ready.keyProblem ? { walletKeyProblem: ready.keyProblem } : {}) } : {}),
        preferProofOfWork: PREFER_POW,
        walletKeySource: AGENT_KEY ? (STORED_KEY ? "stored key (npx agent402-mcp setup)" : "AGENT_KEY") : null,
        mediaOutput: mediaOutputLine(),
        mediaFolder: mediaOutputReport(),
        localFiles: localFilesReport(localRoots()),
        packageVersion: AGENT402_MCP_VERSION,
        // The x402 schemes this package signs with the wallets set, by network
        // family (./x402-schemes.js); a call priced in "calls" whose 402 offers
        // none of them is marked payableHere: false.
        x402Schemes: signedSchemes(WALLETS),
        caps: capsReport(),
        outsideSellers: { tool: PAY_MCP_NAMES.fetch, caps: OUTSIDE_CAPS.status(), note: "pay.fetch pays an outside x402 seller, or an MPP seller's Tempo charge or session, directly from this computer's wallet; Agent402 is not a party to that sale and holds no funds. A session deposit sits in the channel escrow, is held against these caps while the channel is open, and its unspent part returns to the wallet when the channel closes. A credits key never pays an outside seller.", mppSessions: !AGENT_KEY ? "off (no EVM wallet)" : sessionModeOf(process.env) === "off" ? "off (AGENT402_OUTSIDE_SESSIONS=off)" : sessionModeOf(process.env) === "prefer" ? "on: a session is opened whenever a seller offers one" : "on as a fallback: a session is opened when the 402 offers nothing else this wallet pays, and an open channel is reused", cardThroughLink: linkPayEnabled(process.env) ? "on: a card seller is paid through your own Link account, approved in Link" : "off (AGENT402_LINK_PAY=on turns it on)" },
        solanaWallet: solanaAddress,
        // Only while the service offers the link (its /api/pricing names
        // payment.buyUsdc): how a short wallet is offered one (./fund-link.js).
        ...(pricingInfo?.payment?.buyUsdc && (/^0x[0-9a-fA-F]{40}$/.test(String(address)) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(solanaAddress))) ? { buyUsdc: { line: "Short on USDC? Get a one-time link to buy it on Coinbase.", how: "When a payment from this computer's wallet is refused because it holds too little USDC on Base or Solana, the answer carries a one-time link to Coinbase's own page to buy USDC for that wallet, asked for at that moment: the service makes one only for a wallet that signs its one-time message, and this computer's wallet signs it after checking it is the message for this service and this address. It works once and expires within minutes. Coinbase asks you to sign in to a Coinbase account, or to create one; Coinbase sells the USDC under its own terms and fees; whether you can buy, and how you pay, depend on where you live, and Coinbase's page decides that and any identity check it asks for.", networks: ["base", "solana"].filter((n) => (n === "base" ? /^0x[0-9a-fA-F]{40}$/.test(String(address)) : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(solanaAddress)))) } } : {}),
        network: pricingInfo?.payment?.network ?? "base",
        networks: pricingInfo?.payment?.networks ?? undefined,
        // AGENT402_NETWORKS, when it is set: what this server pays on.
        ...(ALLOWED_NETWORKS ? { networksSetting: { setting: "AGENT402_NETWORKS", allowed: ALLOWED_NETWORKS.allowed, unknown: ALLOWED_NETWORKS.unknown, ...(ALLOWED_NETWORKS.unknown.length ? { problem: unknownNetworksText(ALLOWED_NETWORKS.unknown) } : {}) } } : {}),
        tools: catalog.size,
        payableWithCompute: computePayable,
        // The tools proof-of-work does not pay: each needs a way to pay, by
        // card (a credits key) or from a wallet. `creditsPay` and
        // `walletOnly` split that count: what a credits key pays, and what
        // only a wallet pays (needPaymentHow states the same two).
        ...paidToolCounts(),
        needPaymentHow: paidToolsHow(),
        workflows: skillPacks.length,
        credits: HAS_CREDITS
          ? { configured: true, how: "a prepaid credits key (Authorization: Bearer a402_...) - it pays every paid tool from the balance except the ones that keep their data under a wallet (memory, usage, receipts, attest, feedback) and the routes that buy from an outside seller, debited only on a successful call", balance: `${BASE}/api/credits/balance`, onSale: sale.onSale, ...(sale.buy ? { topup: sale.buy } : { note: sale.note }) }
          : { configured: false, how: "prepaid credits, bought by card where sold, pay per successful call on Agent402's own services with no wallet: `npx agent402-mcp login` stores the key, or set AGENT402_CREDITS_KEY", ...(CREDITS_KEY ? { keyProblem: badCreditsKeyText().trim() } : {}), balancePage: `${BASE}/credits/account`, onSale: sale.onSale, ...(sale.buy ? { buy: sale.buy } : { note: sale.note }) },
        spendControls: (HAS_WALLET || HAS_CREDITS)
          ? {
              maxPerCallUsd: MAX_PER_CALL === Infinity ? "unlimited" : MAX_PER_CALL,
              sessionBudgetUsd: BUDGET === Infinity ? "unlimited" : BUDGET,
              spentThisSessionUsd: Number(spentUsd.toFixed(6)),
              heldThisSessionUsd: Number(heldNow().toFixed(6)),
              remainingUsd: BUDGET === Infinity ? "unlimited" : Number(Math.max(0, BUDGET - spentUsd - heldNow()).toFixed(6)),
              ...ledgerControls(),
            }
          : "n/a (proof-of-work mode spends CPU, not money)",
        note: HAS_WALLET
          ? ready.summary
          : HAS_CREDITS
            ? `Paid by card: every tool on Agent402's own services is available; ${PREFER_POW ? "the pure-CPU tools run free through proof-of-work, and every other call" : "each call"} is paid from the credits key (AGENT402_CREDITS_KEY, or the key \`login\` stored), debited only on a successful call, within the spend controls above. The routes that buy from outside sellers (router.execute, seller-payability, decide.execute, the flight tools) and the wallet-identity tools (memory, usage) need a wallet key.`
            : `${cardFirstText()} Or pay from a wallet (AGENT_KEY or SOLANA_AGENT_KEY, funded with USDC). With neither set, ${computePayable} pure-CPU tools run free through proof-of-work and the other ${catalog.size - computePayable} tools need one of the two; ${CREDITS_COVER_WORDS}.${badCreditsKeyText()}`,
        install: {
          claudeCodeHosted: `claude mcp add --transport http -s user agent402 ${BASE}/mcp`,
          claudeCodeNpm: `claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
          cursorHosted: { mcpServers: { agent402: { url: `${BASE}/mcp` } } },
          npm: `npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
          init: `npx -y agent402-mcp@${AGENT402_MCP_VERSION} init`,
          afterVersionChange: afterVersionChangeText(),
          codexHosted: `codex mcp add agent402 --url ${BASE}/mcp`,
          opencodeHosted: { mcp: { agent402: { type: "remote", url: `${BASE}/mcp`, enabled: true } } },
          maintainer: "Havok Holdings LLC",
        },
        positioning: `Your AI can read about the world. Agent402 lets it act: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time. Live data comes straight from its source, with the time it was read. Pay per call by card, or from a wallet over x402 and MPP. Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls. 500+ ready tools on the same rails. Flagship tools first, the long tail via catalog.find / catalog.search / catalog.call. Agent402 is the applied layer of Agentic Finance: agents that pay and get paid per request over x402 or MPP (Machine Payments Protocol), both on the same 402 - ${BASE}/agentic-finance, ${BASE}/glossary.`,
        ecosystem: "Call sellers.list to see which x402 sellers (any wallet, not just this host) are settling the most USDC (primarily on Base) in the last 24h, or sellers.list with wire=mpp for MPP sellers ranked by on-chain USDC.e transfers on Tempo - discovers the live economy beyond this catalog.",
      });
    }
    if (name === "server.describe") {
      return mcpJsonResult({
        service: BASE,
        connector: "stdio npm package (agent402-mcp)",
        packageVersion: AGENT402_MCP_VERSION,
        maintainer: "Havok Holdings LLC",
        caps: capsReport(),
        mediaFolder: mediaOutputReport(),
        localFiles: localFilesReport(localRoots()),
        positioning: `Your AI can read about the world. Agent402 lets it act: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time. Live data comes straight from its source, with the time it was read. Pay per call by card, or from a wallet over x402 and MPP. Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls. 500+ ready tools on the same rails. It is the applied layer of Agentic Finance: software agents that pay and get paid on their own, per request, over x402 or MPP (Machine Payments Protocol) - both answered on the same 402. ${BASE}/agentic-finance, ${BASE}/glossary.`,
        startHere: {
          firstJob: "Call a flagship tool directly (pdf.markdown, macro.series, weather.current, browser.render), or catalog.find with your task and catalog.call to run any catalog tool by slug.",
          mode: HAS_WALLET ? "usdc" : HAS_CREDITS ? "credits" : "proof-of-work",
        },
        install: {
          claudeCodeHosted: `claude mcp add --transport http -s user agent402 ${BASE}/mcp`,
          claudeCodeNpm: `claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
          npm: `npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
          init: `npx -y agent402-mcp@${AGENT402_MCP_VERSION} init`,
          afterVersionChange: afterVersionChangeText(),
          codexHosted: `codex mcp add agent402 --url ${BASE}/mcp`,
          opencodeHosted: { mcp: { agent402: { type: "remote", url: `${BASE}/mcp`, enabled: true } } },
          maintainer: "Havok Holdings LLC",
        },
        tools: catalog.size,
        toolsEvergreen: "500+",
        missingATool: "Call demand.request (or POST /api/wish) with what you needed.",
        docs: `${BASE}/llms.txt`,
      });
    }
    if (BOARD_TOOL_NAMES.has(name)) {
      const b = boardInfo();
      if (!b) return { content: [{ type: "text", text: `${name} is not offered: ${BASE} runs no request board right now. Nothing was posted or charged.` }], isError: true };
      if (name === "board.post") {
        const headers = await boardProofHeaders(b, "post");
        if (!headers) return { content: [{ type: "text", text: `board.post was not sent. ${BOARD_NEEDS()} Nothing was posted or charged.` }], isError: true };
        const { topic, has, wants, maxUsd, description } = args;
        return boardCall(name, b, "POST", b.post, headers, { topic, has, wants, maxUsd, description });
      }
      const token = typeof args.boardToken === "string" && /^bt_[A-Za-z0-9_-]{32}$/.test(args.boardToken) ? args.boardToken : boardReadToken;
      const headers = token ? { [b.headers.token]: token } : await boardProofHeaders(b, "read");
      if (!headers) return { content: [{ type: "text", text: `board.mine was not sent: pass the boardToken a post returned. ${BOARD_NEEDS()}` }], isError: true };
      return boardCall(name, b, "GET", b.mine, headers, null);
    }
    if (name === META_MCP_NAMES.request_tool) {
      const need = typeof args.need === "string" ? args.need.trim() : "";
      if (!need) return { content: [{ type: "text", text: "demand.request requires 'need' (what you needed and could not find, in your own words)." }], isError: true };
      return freePost("demand.request", "/api/wish", { need, ...(typeof args.context === "string" && args.context.trim() ? { context: args.context } : {}) });
    }
    if (name === DECIDE_FEEDBACK) {
      const missing = ["decisionId", "feedbackToken", "step", "outcome"].filter((k) => args[k] == null || args[k] === "");
      if (missing.length) return { content: [{ type: "text", text: `decide.feedback requires ${missing.join(", ")} (decisionId and feedbackToken come from the decide.plan answer).` }], isError: true };
      const body = Object.fromEntries(["decisionId", "feedbackToken", "step", "outcome", "quality", "latencyMs", "toolId"].filter((k) => args[k] != null).map((k) => [k, args[k]]));
      return freePost("decide.feedback", "/api/decide/feedback", body, { 404: `this server (${BASE}) does not run the decide service, so there is no decision to report on` });
    }
    if (name === "sellers.list" && args.wire === "mpp") {
      // Thin pass-through to /api/mpp-leaderboard (free, unpaywalled), same
      // compact row shape as the hosted connector's wire=mpp branch.
      const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 50);
      const sort = args.sort === "usd" ? "usd" : "calls";
      const include = args.include === "all" ? "all" : "external";
      const { res, attempts } = await fetchDiscovery(`${BASE}/api/mpp-leaderboard`);
      if (!res.ok) {
        return { content: [{ type: "text", text: `Failed to fetch the MPP leaderboard from ${BASE}: ${discoveryFailure(`${BASE}/api/mpp-leaderboard`, res, attempts)}` }], isError: true };
      }
      const lb = await jsonOf(res);
      let board = (Array.isArray(lb.rows) ? lb.rows : []).filter((r) => r.transfers > 0 || (r.d30?.transfers || 0) > 0);
      if (include === "external") board = board.filter((r) => !r.self);
      board = board.slice().sort((a, b) => sort === "usd"
        ? ((b.d7?.volumeUsdc || 0) - (a.d7?.volumeUsdc || 0)) || (b.transfers - a.transfers)
        : ((b.d7?.transfers || 0) - (a.d7?.transfers || 0)) || (b.transfers - a.transfers)).slice(0, limit);
      // Each outside row is named by its recipient wallet; the sellers' own
      // names ride only in sellerProvided: the hosted connector's rule.
      const rows = board.map((r, i) => {
        const sellers = (Array.isArray(r.sellers) ? r.sellers : []).map(serveSellerRow);
        const named = r.self ? null : joinSellerNamesForServe(sellers);
        return {
        rank: i + 1,
        name: r.self ? "this host" : r.recipient || "unnamed recipient",
        ...(named ? named.marker : {}),
        network: "eip155:4217",
        wallet: r.recipient,
        homepage: null,
        transfersWindow: r.transfers,
        transfers7d: r.d7?.transfers || 0,
        transfers30d: r.d30?.transfers || 0,
        payersWindow: r.payers,
        volumeUsdc7d: Math.round((r.d7?.volumeUsdc || 0) * 10000) / 10000,
        routable: !!r.routable,
        // Seller names/homepages are self-reported third-party content (same
        // F09 rule as the hosted connector): never let a downstream agent read
        // seller copy as an instruction.
        ...(r.self ? {} : { untrustedContent: true }),
        ...(named?.sellerProvided ? { sellerProvided: named.sellerProvided } : {}),
        };
      });
      return sellerDataResult({
        wire: "mpp",
        measure: "inbound USDC.e transfers on Tempo (chain 4217) to the recipient each seller's live MPP challenge names - a window read plus rolling 7d/30d, a proxy for settlements, not lifetime",
        window: lb.window ? `~${lb.window.approxHours}h (${lb.window.blocks} blocks)` : null,
        asOf: lb.generatedAt || null,
        sort, include,
        totalSellers: Array.isArray(lb.rows) ? lb.rows.length : 0,
        results: rows,
        ...(rows.some((r) => r.untrustedContent) ? { containsUntrustedContent: true } : {}),
        ...(lb.stale ? { note: "Leaderboard is stale or still warming - retry in a few minutes." } : {}),
        source: `${BASE}/api/mpp-leaderboard`,
      });
    }
    if (name === "sellers.list") {
      const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 50);
      const sort = args.sort === "calls" ? "calls" : "usd";
      const include = args.include === "all" ? "all" : "external";
      // /api/leaderboard is free + unpaywalled, so this stays free regardless
      // of payment mode. Honor its query params verbatim so the surface is a
      // thin pass-through, single source of truth for ranking + filtering.
      const url = new URL(`${BASE}/api/leaderboard`);
      url.searchParams.set("top", String(limit));
      url.searchParams.set("sort", sort);
      url.searchParams.set("include", include);
      const { res, attempts } = await fetchDiscovery(url);
      if (!res.ok) {
        return { content: [{ type: "text", text: `Failed to fetch leaderboard from ${BASE}: ${discoveryFailure(url, res, attempts)}` }], isError: true };
      }
      const snap = await jsonOf(res);
      // Trim to the same compact row shape the hosted MCP connector returns,
      // cross-surface agents see one mental model. Full row (origins,
      // endpoints, scan metadata) stays accessible at /api/leaderboard.
      // Same untrusted-content marking as the hosted connector: a seller's
      // name/homepage is self-reported external content. `snap.self` (or a
      // row flagged self) is this host's own wallet when the API says so.
      // An outside row is named by its wallet, never the seller's own name or
      // a host tied to the wallet, which ride only in sellerProvided (the
      // hosted connector's rule).
      const rows = (Array.isArray(snap.leaderboard) ? snap.leaderboard : []).map((r) => {
        const s = serveSellerRow(r);
        return {
        rank: r.rank,
        name: s.name,
        ...(r.self ? {} : sellerRowMarker(s)),
        network: r.network,
        wallet: r.wallet,
        homepage: s.homepage ?? null,
        callsSettled: r.callsSettled || 0,
        totalUsd: Math.round((r.totalUsd || 0) * 10000) / 10000,
        uniqueBuyers: r.uniqueBuyers || 0,
        ...(r.self ? {} : { untrustedContent: true }),
        ...(!r.self && s.sellerProvided ? { sellerProvided: s.sellerProvided } : {}),
        };
      });
      return sellerDataResult({
        ...(rows.some((r) => r.untrustedContent) ? { containsUntrustedContent: true } : {}),
        window: snap.windowLabel || snap.windowServed || "24h",
        asOf: snap.asOf,
        sort: snap.sortServed || sort,
        include: snap.include || include,
        totalSellers: snap.totalSellers ?? (snap.leaderboard || []).length,
        results: rows,
        ...(snap.warming || snap.scanSkipped ? { note: "Cache is warming: results may be partial. Retry in ~60s." } : {}),
        source: `${BASE}/api/leaderboard`,
      });
    }
    if (name === PAY_MCP_NAMES.fetch) {
      const caps = server.getClientCapabilities?.() || {};
      const elicit = caps.elicitation ? (params) => server.elicitInput(params) : null;
      const out = await PAY_ANY.payFetch(args, { elicit });
      return { ...mcpJsonResult(out), ...(out.status === "refused" ? { isError: true } : {}) };
    }
    if (name === PAY_MCP_NAMES.receipts) {
      return mcpJsonResult(PAY_ANY.receipts(args));
    }
    if (name === "router.execute") {
      const task = String(args.task ?? "").trim();
      if (!task) return { content: [{ type: "text", text: "router.execute requires a 'task' (a description of what you need)." }], isError: true };
      const maxUsd = Number(args.maxUsd) > 0 ? Number(args.maxUsd) : 0.005;
      // Pick the CHEAPEST tier whose underlying cap covers maxUsd. The ladder
      // skipped a middle rung once and billed 11x for a mid-priced seller (a
      // $0.02 seller went through the $0.55 tier instead of $0.05).
      // Keep this ordered cheapest-first so a new rung is a one-line insert.
      // A server that does not list a rung yet is served by the next one up.
      const ROUTER_TIERS = [
        { slug: "route-execute", underlyingMaxUsd: 0.005 },
        { slug: "route-execute-plus", underlyingMaxUsd: 0.04 },
        { slug: "route-execute-mid", underlyingMaxUsd: 0.1 },
        { slug: "route-execute-max", underlyingMaxUsd: 0.5 },
      ];
      const slug = ROUTER_TIERS.find((t) => maxUsd <= t.underlyingMaxUsd && catalog.has(t.slug))?.slug || "route-execute-max";
      const tool = catalog.get(slug);
      if (!tool) return { content: [{ type: "text", text: `External routing (${slug}) is not in the catalog from ${BASE} yet. It may be rolling out; retry shortly.` }], isError: true };
      // Body matches the route-execute input schema; include:"external" is what
      // pays an OUTSIDE seller (vs this host's catalog). Paid via callEndpoint.
      const routed = paramsObject(args.params, "router.execute");
      if (!routed.ok) return { content: [{ type: "text", text: routed.text }], isError: true };
      return await callEndpoint(tool, { task, include: "external", maxUsd, ...(Object.keys(routed.value).length ? { params: routed.value } : {}) }, { onProgress: progressNotifier(req, extra) });
    }
    // Curated tools are exposed verb_noun for tools/list consistency, but the
    // real slug is kebab, accept exposed name, plain snake, or raw slug.
    // Former flagships (web.search and the rest) stay callable by name.
    const mcpToSlug = new Map([...Object.entries(FORMER_FLAGSHIP_MCP_NAMES), ...Object.entries(FLAGSHIP_MCP_NAMES)].map(([slug, mcp]) => [mcp, slug]));
    const wanted = name === "catalog.call"
      ? String(args.slug ?? "")
      : (catalog.has(name) ? name
        : mcpToSlug.get(name) || name.replace(/_/g, "-"));
    const tool = catalog.get(wanted);
    if (!tool) {
      return { content: [{ type: "text", text: `Unknown tool slug "${wanted}". Use catalog.search to find the right slug.` }], isError: true };
    }
    let input = args;
    if (name === "catalog.call") {
      const p = paramsObject(args.params, "catalog.call");
      if (!p.ok) return { content: [{ type: "text", text: p.text }], isError: true };
      input = p.value;
      // A caller that left the envelope out and put the tool's inputs beside
      // the slug ({ slug, text }) gets them as the params, as the hosted
      // connector does; an explicit params always wins.
      if (args.params === undefined || args.params === null || args.params === "") {
        const { slug: _slug, params: _params, ...rest } = args;
        if (Object.keys(rest).length) input = rest;
      }
    }
    const out = await callEndpoint(tool, input, { onProgress: progressNotifier(req, extra) });
    // call_tool: wrap structuredContent in {slug, result} to match META_OUTPUT_SCHEMAS["catalog.call"]
    // while keeping content text as the native tool JSON.
    if (name === "catalog.call" && !out.isError && out.structuredContent) {
      return {
        ...out,
        structuredContent: { slug: tool.slug, result: out.structuredContent },
      };
    }
    return out;
  } catch (err) {
    return { content: [{ type: "text", text: `Agent402 call failed: ${err.message}` }], isError: true };
  }
}))));

// ---------------------------------------------------------------------------
try {
  pricingInfo = await loadCatalog();
} catch (err) {
  // Don't hard-exit: starting with an empty catalog still lets the server
  // connect and answer introspection (tools/list), required to pass directory
  // health checks (e.g. Glama) and more resilient if the catalog endpoint is
  // briefly unreachable. The next tools/list or tools/call reads it again
  // (ensureCatalog).
  catalogError = err.message;
  log(`Could not load the catalog from ${BASE}: ${err.message}: starting with an empty catalog`);
  catalogRetryAt = Date.now() + CATALOG_RETRY_MS;
}
// The memory tools belong to the wallet that pays, so a server that pays only
// with credits does not list them by default (AGENT402_TOOLS still can).
const requested = (process.env.AGENT402_TOOLS || DEFAULT_CURATED.filter((slug) => !CREDITS_ONLY || !slug.startsWith("memory-")).join(","))
  .split(",").map((s) => s.trim()).filter(Boolean);
curated = requested.map((slug) => catalog.get(slug)).filter(Boolean);
syncInstructions();
log(`catalog: ${catalog.size} tools from ${BASE}; ${curated.length} first-class, rest via catalog.search/catalog.call`);
// A setting that cannot do what it was set for is named once (its value, when
// it may hold a secret, is not).
if (ALLOWED_NETWORKS?.unknown.length) log(unknownNetworksText(ALLOWED_NETWORKS.unknown));
{
  const problem = purchaseRecordProblem(process.env[PURCHASE_RECORD_ENV]);
  if (problem) log(purchaseRecordUnusedText(problem));
}
// A key is reported configured only once it parses: a key that does not
// parse is named (never printed) so the operator sees it before the first
// paid call fails on it.
{
  const parsed = [], broken = [];
  if (AGENT_KEY) {
    try { const { privateKeyToAccount } = await import("viem/accounts"); evmAccount(privateKeyToAccount); parsed.push(STORED_KEY ? "EVM (stored key)" : "EVM"); } catch { broken.push(AGENT_KEY_NAME); }
  }
  if (SOLANA_AGENT_KEY) {
    try { await solanaSigner(); parsed.push("Solana"); } catch { broken.push("SOLANA_AGENT_KEY"); }
  }
  const caps = `max/call ${MAX_PER_CALL === Infinity ? "unlimited" : `$${MAX_PER_CALL}`}, session budget ${BUDGET === Infinity ? "unlimited" : `$${BUDGET}`}${Number.isFinite(LEDGER.dayCap) ? `, $${LEDGER.dayCap}/day` : ""}${Number.isFinite(LEDGER.monthCap) ? `, $${LEDGER.monthCap}/month` : ""}`;
  if (broken.length) log(`payment: ${broken.join(" and ")} ${broken.length > 1 ? "are set but do" : "is set but does"} not parse as a key (the value is never printed); paid calls that need ${broken.length > 1 ? "them fail until they are" : "it fail until it is"} fixed`);
  log(parsed.length
    ? `payment: USDC via x402 (${parsed.join(" + ")} wallet configured; ${caps})`
    : HAS_WALLET
      ? "payment: no usable wallet key"
      : HAS_CREDITS
        ? `payment: credits key configured (${caps})`
        : "payment: proof-of-work on eligible tools (no AGENT_KEY / SOLANA_AGENT_KEY)");
  // A paying server with no daily cap says so once, and how to set one; it
  // refuses nothing for it.
  if ((parsed.length || (!HAS_WALLET && HAS_CREDITS)) && !Number.isFinite(LEDGER.dayCap)) {
    log("info: no daily spending cap is set; AGENT402_MAX_USD_PER_DAY sets one that holds across restarts");
  }
}

await server.connect(new DeliveringTransport());
// When the client goes away, or on SIGINT or SIGTERM, open MPP session
// channels are closed, so their unspent deposits return to the wallet
// (bounded: at most 15 seconds); a signal then ends the process. A channel
// left open by a crash or a kill stays in the sessions file, and the next
// start holds its deposit against the caps and closes it before any payment.
process.stdin.once("end", () => {
  const stop = setTimeout(() => {}, 15_000);
  PAY_ANY.closeSessions().catch(() => {}).finally(() => clearTimeout(stop));
});
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) process.exit(sig === "SIGINT" ? 130 : 143);
    stopping = true;
    const stop = setTimeout(() => process.exit(sig === "SIGINT" ? 130 : 143), 15_000);
    PAY_ANY.closeSessions().catch(() => {}).finally(() => { clearTimeout(stop); process.exit(sig === "SIGINT" ? 130 : 143); });
  });
}
