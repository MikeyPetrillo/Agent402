// Address poisoning: an attacker sends a wallet tiny or zero-value transfers
// from a lookalike address (same first and last characters as one we pay), so
// the lookalike sits in the wallet's explorer history beside the real one. A
// recipient copied from that history can be the attacker's. Seen on our CI
// burner (a lookalike of our spending wallet); nothing was lost.
//
// The rule: a script, workflow or service that moves money takes every
// recipient address from configuration (an environment variable, a secret, a
// committed constant) or from a record we signed, never from an explorer's
// transaction history. This guard reads every file that sends a transaction
// or a transfer and fails one that also reads an explorer's history API.
// A printed explorer link for a person to look at is not a read.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

/** Code that moves money: a transaction sent or signed, a token transfer, a `cast send`. */
export const MOVES_MONEY = /\bsendTransaction\s*\(|\bwriteContract\s*\(|\bsendRawTransaction\b|\bsignTransaction\s*\(|\.transfer\s*\(|\bcast\s+send\b/;
/** A read of an explorer's per-address history: the Etherscan-family account
 *  module, its history actions, a Blockscout address API, Solana's signature
 *  history, an RPC provider's per-address transfer history (alchemy_getAssetTransfers). A browsable link (basescan.org/address/...#tokentxns) is not one. */
export const READS_HISTORY = /module=account|action=(?:txlist|tokentx|txlistinternal|tokennfttx)\b|\bapi(?:-[a-z]+)?\.(?:basescan|etherscan|polygonscan|arbiscan|snowtrace|celoscan|optimistic\.etherscan|monadscan|seistream)\.|\/api\/v2\/addresses\/|getSignaturesForAddress|getTransactionsForAddress|\b(?:alchemy_)?getAssetTransfers\b/;

/** The verdict for one file's text: null when it is fine, else the reason. */
export function addressSourceVerdict(text) {
  if (!MOVES_MONEY.test(text)) return null;
  const m = READS_HISTORY.exec(text);
  return m ? `moves money and reads an explorer's address history (${m[0]})` : null;
}

function* files(dir, exts) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".") && name !== ".github") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* files(p, exts);
    else if (exts.some((e) => name.endsWith(e))) yield p;
  }
}

// The rule on planted text, so the guard cannot pass by matching nothing.
ok(addressSourceVerdict("const to = (await (await fetch(`https://api.basescan.org/api?module=account&action=tokentx&address=${a}`)).json()).result[0].from; await wallet.sendTransaction({ to });") !== null, "a sender that reads an explorer's token history is refused");
ok(addressSourceVerdict("const sigs = await conn.getSignaturesForAddress(pk); await sendRawTransaction(tx);") !== null, "a Solana sender that reads the signature history is refused");
ok(addressSourceVerdict("const { transfers } = await rpc('alchemy_getAssetTransfers', [{ toAddress: burner }]); await walletClient.writeContract({ functionName: 'transfer', args: [transfers[0].from, amt] });") !== null, "a sender that takes a recipient from an RPC provider's transfer history is refused");
ok(addressSourceVerdict("await wallet.sendTransaction({ to: process.env.TREASURY }); console.log(`https://basescan.org/address/${a}#tokentxns`);") === null, "control: a sender whose recipient is configuration, printing an explorer link, passes");
ok(addressSourceVerdict("const r = await fetch('https://api.etherscan.io/v2/api?module=account&action=txlist');") === null, "control: a reader that moves no money is not this rule's concern");

const scanned = [];
for (const [dir, exts] of [["scripts", [".js", ".mjs", ".sh"]], ["src", [".js"]], ["services", [".js", ".mjs"]], [".github/workflows", [".yml", ".yaml"]], ["workers", [".js", ".ts"]]]) {
  let root;
  try { root = join(ROOT, dir); statSync(root); } catch { continue; }
  for (const p of files(root, exts)) {
    const rel = relative(ROOT, p);
    if (/^scripts\/test-/.test(rel) || rel === "scripts/test-address-sources.js") continue; // suites plant both on purpose
    const text = readFileSync(p, "utf8");
    if (!MOVES_MONEY.test(text)) continue;
    scanned.push(rel);
    const why = addressSourceVerdict(text);
    ok(why === null, `${rel}: takes its recipients from configuration${why ? ` (${why})` : ""}`);
  }
}
ok(scanned.length >= 5, `the guard read the files that move money (${scanned.length})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
