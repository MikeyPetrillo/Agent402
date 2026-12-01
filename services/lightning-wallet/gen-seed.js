// Make a new wallet seed with this service's own SDK and write it to a file
// of mode 0600, printing nothing secret:
//
//   cd services/lightning-wallet && npm ci && node gen-seed.js <path> [network]
//
// The SDK opens a fresh wallet with no seed given and returns the mnemonic it
// made (SparkWallet.initialize). The file is created exclusively (an existing
// file is never overwritten). Printed: the path and the word count only.
import { openSync, writeSync, closeSync, fsyncSync } from "node:fs";
import { NETWORKS } from "./spark-adapter.js";

const [path, networkArg = "mainnet"] = process.argv.slice(2);
if (!path) { console.error("usage: node gen-seed.js <output path> [mainnet|signet|regtest]"); process.exit(2); }
if (!NETWORKS.includes(networkArg)) { console.error("network must be mainnet, signet or regtest"); process.exit(2); }
const { SparkWallet } = await import(["@buildonspark", "spark-sdk"].join("/"));
const { wallet, mnemonic } = await SparkWallet.initialize({ options: { network: networkArg.toUpperCase() } });
if (typeof mnemonic !== "string" || mnemonic.trim().split(/\s+/).length < 12) { console.error("the SDK returned no mnemonic"); process.exit(1); }
const fd = openSync(path, "wx", 0o600);
try { writeSync(fd, `${mnemonic.trim()}\n`); fsyncSync(fd); } finally { closeSync(fd); }
try { await wallet?.cleanupConnections?.(); } catch { /* closing only */ }
console.log(`wrote a ${mnemonic.trim().split(/\s+/).length}-word seed to ${path} (mode 0600)`);
process.exit(0);
