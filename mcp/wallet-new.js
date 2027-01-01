// `npx agent402-mcp wallet new`: makes a fresh wallet key on this computer,
// stores it where `npx agent402-mcp setup` would (the OS credential store,
// ./key-store.js, else a 0600 file with a warning), and prints the wallet's
// address, how to fund it and the client config. The key is never printed,
// logged or passed on a command line. A key already stored is never replaced:
// the wallet it opens may hold funds.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { configDir } from "./config-dir.js";
import { DAY_CAP_HOW } from "./spend-ledger.js";
import { evmKeyOrNull } from "./wallet-key.js";
import { keyStoreKind, storeKey, fileReason, readStoredKey, removeKeyFile, runCommand, keyFileProblem } from "./key-store.js";
import { configSnippets } from "./setup.js";
import { packageVersion, pasteCommand, unknownOptionText } from "./settings.js";

export const WALLET_USAGE = `Usage: npx agent402-mcp wallet new      (makes a wallet key on this computer and stores it for the MCP server)
       npx agent402-mcp wallet export   (prints the stored wallet key so you can back it up)

wallet export shows the wallet's address and a warning, asks you to type yes, then prints the key.
It refuses when the output is not a terminal (a pipe or a file) unless you add --force.
  --yes     print without asking
  --force   print even when the output is not a terminal`;

/** What `wallet new` and `init --wallet` say about an unfunded wallet: the free tools do not wait for it. */
export const EMPTY_WALLET_LINE = "Free tools keep working while the wallet is empty: a tool that proof-of-work can pay runs that way until the wallet holds enough, and paid tools start working once it is funded.";

/** What `wallet new` and `init --wallet` say for a key file they refuse to read. */
export function untrustedKeyText(detail) {
  return `A wallet-key file is in the config folder, but ${detail}, so it was not read and no wallet address is shown for it. Nothing was made or changed. Do not fund any address from it. If you did not put it there, delete it; then make the folder yours and private (chmod 700, the file chmod 600) or set AGENT402_CONFIG_DIR to a folder only you can write, and run this again.`;
}

/** The wallet address of the key already stored on this computer, or null:
 *  none is stored, the store is off, or its file is not trusted. The key
 *  itself never leaves this function. */
export function storedWalletAddress({ env = process.env, run = runCommand, platform = process.platform } = {}) {
  const key = evmKeyOrNull(readStoredKey({ kind: keyStoreKind({ env, platform, run }), dir: configDir({ env, platform }), run }) || "");
  return key ? privateKeyToAccount(key).address : null;
}

/**
 * Make and store a fresh wallet key; never replaces a stored one. Returns
 * { made: true, address, where, warning?, notes } or { made: false, address?,
 * reason, notes } (address set when a key is already stored). The key itself
 * never leaves this function.
 */
export function makeWallet({ env = process.env, run = runCommand, platform = process.platform, generate = generatePrivateKey } = {}) {
  const notes = [];
  const dir = configDir({ env, platform });
  let kind = keyStoreKind({ env, platform, run });
  if (kind === "off") return { made: false, reason: "off", notes };
  const existing = evmKeyOrNull(readStoredKey({ kind, dir, run }) || "");
  if (existing) return { made: false, reason: "exists", address: privateKeyToAccount(existing).address, notes };
  // A key file that fails the folder and file check is never read (so no
  // address is shown for it) and never replaced: the person decides.
  const problem = keyFileProblem(dir);
  if (problem) return { made: false, reason: "untrusted", detail: problem, notes };
  const key = generate();
  const address = privateKeyToAccount(key).address;
  let saved = storeKey(key, { kind, dir, run, why: fileReason({ env }) });
  if (!saved.stored && kind !== "file") {
    notes.push(`Note: ${saved.reason}; storing it in a file instead.`);
    kind = "file";
    saved = storeKey(key, { kind, dir, run, why: fileReason({ env, refused: true }) });
  } else if (saved.stored && kind !== "file") removeKeyFile(dir);
  if (!saved.stored) return { made: false, reason: "store", detail: saved.reason, notes };
  return { made: true, address, where: saved.where, warning: saved.warning, notes };
}

/**
 * Run `wallet new`. Returns the process exit code.
 * @param {{argv?: string[], output?: NodeJS.WriteStream, env?: object, run?: Function, platform?: string, generate?: () => string}} o
 */
export async function runWalletNew({ argv = [], output = process.stdout, env = process.env, run = runCommand, platform = process.platform, generate = generatePrivateKey } = {}) {
  const say = (s = "") => output.write(`${s}\n`);
  const bad = unknownOptionText(argv);
  if (bad) { say(bad); say(WALLET_USAGE); return 1; }
  const w = makeWallet({ env, run, platform, generate });
  for (const n of w.notes) say(n);
  if (w.reason === "off") { say("AGENT402_KEY_STORE=off turns every key store off, so there is nowhere to keep a new key. Unset it and run this again."); return 1; }
  if (w.reason === "exists") {
    say(`A wallet key is already stored (wallet ${w.address}). Nothing was changed: a new key would replace it, and the funds in that wallet would be out of reach.`);
    say(`The MCP server uses that wallet whenever AGENT_KEY is not set. To use a different one, run \`${pasteCommand("setup", { env, platform })}\` and paste its key.`);
    return 1;
  }
  if (w.reason === "untrusted") { say(untrustedKeyText(w.detail)); return 1; }
  if (w.reason === "store") { say(`Could not store the new key: ${w.detail}. Nothing was made.`); return 1; }
  const { address } = w;
  const saved = { where: w.where, warning: w.warning };
  say("New Agent402 wallet made on this computer.");
  say("");
  say(`Wallet address: ${address}`);
  say(`The key is stored in ${saved.where} and is never shown. Keep only a few dollars in this wallet.`);
  if (saved.warning) say(`Warning: ${saved.warning}.`);
  say("");
  say("Fund it with USDC on Base, no ETH needed: send a few dollars of USDC on the Base network to the address above. A Base payment is an authorization you sign, and the facilitator pays the network fee.");
  say(EMPTY_WALLET_LINE);
  say(`To back the key up, run \`${pasteCommand("wallet export", { env, platform })}\` in a terminal. Without a backup, a lost or reset computer loses the wallet.`);
  const s = configSnippets(packageVersion(), { env, platform });
  say("");
  say("Claude Code, run:");
  say(`  ${s.claudeCode}`);
  say("");
  say("Claude Desktop (claude_desktop_config.json) or Grok Build, formerly Cursor (~/.cursor/mcp.json), add:");
  say(s.claudeDesktop.split("\n").map((l) => `  ${l}`).join("\n"));
  say("");
  say("Restart the client. The server reads the stored key whenever AGENT_KEY is not set. Each call is capped at $5 unless AGENT402_MAX_PER_CALL says otherwise.");
  say(DAY_CAP_HOW);
  return 0;
}

/**
 * Run `wallet export`: print the stored wallet key for a backup. Only on this
 * explicit command, after the wallet's address and a warning on stderr and a
 * typed yes (or --yes); refused when stdout is not a terminal unless --force,
 * so the key does not land in a pipe, a file or a tool's captured output by
 * accident. Only the key lands on stdout. Returns the process exit code.
 * @param {{argv?: string[], output?: NodeJS.WriteStream, errput?: NodeJS.WriteStream, input?: NodeJS.ReadStream, env?: object, run?: Function, platform?: string}} o
 */
export async function runWalletExport({ argv = [], output = process.stdout, errput = process.stderr, input = process.stdin, env = process.env, run = runCommand, platform = process.platform } = {}) {
  const note = (s = "") => errput.write(`${s}\n`);
  const unknown = argv.find((a) => a !== "--force" && a !== "--yes");
  if (unknown !== undefined) { note(`unknown option ${String(unknown).replace(/[^\x20-\x7e]/g, "?").slice(0, 40)}`); note(WALLET_USAGE); return 1; }
  const dir = configDir({ env, platform });
  const kind = keyStoreKind({ env, platform, run });
  if (kind === "off") { note("AGENT402_KEY_STORE=off turns every key store off, so there is no stored key to export. Unset it and run this again."); return 1; }
  const key = evmKeyOrNull(readStoredKey({ kind, dir, run }) || "");
  if (!key) {
    const problem = keyFileProblem(dir);
    note(problem ? untrustedKeyText(problem) : "No wallet key is stored on this computer, so there is nothing to export. `npx agent402-mcp wallet new` makes one. A key set in AGENT_KEY lives in your client config, not in the key store.");
    return 1;
  }
  if (!output.isTTY && !argv.includes("--force")) {
    note("Refused: `wallet export` prints the wallet's private key, and the output here is not a terminal (it is a pipe, a file or a tool's captured output). Run it yourself in a terminal, or add --force to print it anyway. Nothing was printed.");
    return 1;
  }
  note(`This prints the private key of wallet ${privateKeyToAccount(key).address}.`);
  note("Warning: anyone who sees this key can spend everything the wallet holds. Do not paste it into a chat, an AI assistant, a ticket or an email. Keep it in a password manager, and keep only a few dollars in this wallet.");
  if (!argv.includes("--yes")) {
    const { createInterface } = await import("node:readline");
    const rl = createInterface({ input, output: errput, terminal: false });
    errput.write("Type yes to print the key: ");
    const answer = await new Promise((resolve) => { let got = false; rl.once("line", (l) => { got = true; resolve(l); }); rl.once("close", () => { if (!got) resolve(""); }); });
    rl.close();
    if (String(answer).trim().toLowerCase() !== "yes") { note(""); note("Nothing was printed."); return 1; }
  }
  output.write(`${key}\n`);
  note("That line is the key. Store it now, then clear this terminal's scrollback.");
  return 0;
}
