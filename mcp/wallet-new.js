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
import { keyStoreKind, storeKey, readStoredKey, removeKeyFile, runCommand, keyFileProblem } from "./key-store.js";
import { configSnippets } from "./setup.js";

export const WALLET_USAGE = "Usage: npx agent402-mcp wallet new   (makes a wallet key on this computer and stores it for the MCP server)";

/** What `wallet new` and `init --wallet` say for a key file they refuse to read. */
export function untrustedKeyText(detail) {
  return `A wallet-key file is in the config folder, but ${detail}, so it was not read and no wallet address is shown for it. Nothing was made or changed. Do not fund any address from it. If you did not put it there, delete it; then make the folder yours and private (chmod 700, the file chmod 600) or set AGENT402_CONFIG_DIR to a folder only you can write, and run this again.`;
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
  let saved = storeKey(key, { kind, dir, run });
  if (!saved.stored && kind !== "file") {
    notes.push(`Note: ${saved.reason}; storing it in a file instead.`);
    kind = "file";
    saved = storeKey(key, { kind, dir, run });
  } else if (saved.stored && kind !== "file") removeKeyFile(dir);
  if (!saved.stored) return { made: false, reason: "store", detail: saved.reason, notes };
  return { made: true, address, where: saved.where, warning: saved.warning, notes };
}

/**
 * Run `wallet new`. Returns the process exit code.
 * @param {{output?: NodeJS.WriteStream, env?: object, run?: Function, platform?: string, generate?: () => string}} o
 */
export async function runWalletNew({ output = process.stdout, env = process.env, run = runCommand, platform = process.platform, generate = generatePrivateKey } = {}) {
  const say = (s = "") => output.write(`${s}\n`);
  const w = makeWallet({ env, run, platform, generate });
  for (const n of w.notes) say(n);
  if (w.reason === "off") { say("AGENT402_KEY_STORE=off turns every key store off, so there is nowhere to keep a new key. Unset it and run this again."); return 1; }
  if (w.reason === "exists") {
    say(`A wallet key is already stored (wallet ${w.address}). Nothing was changed: a new key would replace it, and the funds in that wallet would be out of reach.`);
    say("The MCP server uses that wallet whenever AGENT_KEY is not set. To use a different one, run `npx agent402-mcp setup` and paste its key.");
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
  const s = configSnippets();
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
