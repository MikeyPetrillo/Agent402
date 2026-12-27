// Our own wallets' public addresses: the one list every reader starts from
// when its variable (OUR_WALLETS, OUR_SOLANA_WALLETS) is unset: the server
// (src/revenue-live.js) and the revenue scans (scripts/revenue-scan.js,
// scripts/revenue-scan-solana.js). An address is listed only on proof that we
// hold its key.
import { isHostedService } from "./operator-identity.js";
export const OWN_EVM_WALLETS = Object.freeze([
  "0xfeda7403aabe9a492ed70e810b396d8548a4a022",
  "0x902dcf34e53695bdea2ffb354b1a2e58bd598256",
  "0x77065d81e18ad403bcd6e9a0616b288e16744121",
  "0x24e6a249111ae0cc8ea09f487a114f7e7ef15e12",
  "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0",
  "0xaf13aa07e7360cc56b3dabf649ffef087c0cd5a6",
  "0x130ce484c8046988ae8e2804289eaf4c7c67f30d",
  "0x80665a362793b4b67b2ec58f5dd8f0006e5560c7",
  "0x606fe24fd9c26d0859b565ed5922eeb8afc513bb",
  "0x406677314cd41770d9800dc2c19883cbd0ab2bd4",
]);
export const OWN_SOLANA_WALLETS = Object.freeze([
  "9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o",
  "J7aN3PLJnTCF5qpEnvJHJsnCjcGuqC2rYtEM8Gv3xwg",
  "8KqQG8MefNvQEQmp9gBjov39DXcWsUpSeqjL9pPCGKKE",
]);

// OUR_WALLETS_EXTRA adds EVM addresses to the list in use (the committed one,
// or OUR_WALLETS when that is set) and replaces nothing: the place for a test
// wallet of ours whose address is kept out of the repository. Comma-separated
// 0x addresses in any case; an entry that is not a 40-hex address is dropped
// and counted in `dropped`.
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;
/** The Solana wallets a SERVER uses when OUR_SOLANA_WALLETS is unset: the
 *  committed list on the hosted service, this server's own
 *  SOLANA_WALLET_ADDRESS (or none) anywhere else. */
export function ownSolanaDefault(env = process.env) {
  if (isHostedService(env.BASE_URL, env)) return OWN_SOLANA_WALLETS.join(",");
  return String(env.SOLANA_WALLET_ADDRESS || "").trim();
}
export function ownEvmWalletsFrom(env = process.env, { server = false } = {}) {
  const split = (v) => String(v || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  // The committed list is the hosted company's own wallets. A SERVER run by
  // someone else (`server: true`, src/revenue-live.js) starts from the wallet
  // it is configured to receive at, so its revenue page never counts another
  // company's payments as its own. The scan scripts keep the committed list.
  const committed = !server || isHostedService(env.BASE_URL, env);
  const base = split(env.OUR_WALLETS || (committed ? OWN_EVM_WALLETS.join(",") : EVM_ADDRESS.test(String(env.WALLET_ADDRESS || "").toLowerCase()) ? env.WALLET_ADDRESS : ""));
  const extra = split(env.OUR_WALLETS_EXTRA);
  const kept = extra.filter((a) => EVM_ADDRESS.test(a));
  return { wallets: [...new Set([...base, ...kept])], dropped: extra.length - kept.length };
}
