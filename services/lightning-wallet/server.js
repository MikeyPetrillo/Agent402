// The Lightning wallet service: the only process that holds the receive
// wallet's seed and the wallet SDK. The main server reaches it over Railway
// private networking (src/lightning-wallet-remote.js). See app.js for the
// surface and auth.js for the signatures.
//
// Environment (this service only):
//   LIGHTNING_WALLET_MNEMONIC          the wallet's seed (secret; read once, then removed from the environment; never logged)
//   LIGHTNING_NETWORK                  mainnet | signet | regtest
//   LIGHTNING_WALLET_SECRET            the shared request-signing secret (secret; 32 characters or more), the same value as the main server's
//   PORT                               the port to listen on (Railway sets it)
//   HOST                               the address to bind (default "::", which Railway private networking reaches)
//   LIGHTNING_WALLET_PAY_MAX_SATS      most one send may move, fee included (default 5000)
//   LIGHTNING_WALLET_PAY_DAY_MAX_SATS  most all sends may move in 24 hours (default 20000)
import { createServer } from "node:http";
import { createWalletService } from "./app.js";
import { loadSparkWallet, NETWORKS } from "./spark-adapter.js";

const env = process.env;
const intEnv = (name, dflt, lo, hi) => { const n = Number(env[name]); return Number.isSafeInteger(n) && String(env[name] ?? "").trim() !== "" ? Math.min(hi, Math.max(lo, n)) : dflt; };
const fatal = (m) => { console.error(`[lightning-wallet] ${m}`); process.exit(1); };

const secret = String(env.LIGHTNING_WALLET_SECRET || "");
const network = String(env.LIGHTNING_NETWORK || "").trim().toLowerCase();
const seed = String(env.LIGHTNING_WALLET_MNEMONIC || "").trim();
delete env.LIGHTNING_WALLET_MNEMONIC;
if (secret.length < 32) fatal("LIGHTNING_WALLET_SECRET is missing or shorter than 32 characters");
if (!NETWORKS.includes(network)) fatal("LIGHTNING_NETWORK must be mainnet, signet or regtest");
if (!seed) fatal("LIGHTNING_WALLET_MNEMONIC is missing");

let wallet = null;
let state = "starting";
async function load() {
  const r = await loadSparkWallet({ seed, network });
  wallet = r.wallet;
  state = r.state;
  if (!wallet && state === "init-failed") setTimeout(() => { void load(); }, 60_000).unref();
}
void load();

const handler = createWalletService({
  secret, network, walletOf: async () => wallet, walletState: () => state,
  payMaxSats: intEnv("LIGHTNING_WALLET_PAY_MAX_SATS", 5_000, 1, 10_000_000),
  payDayMaxSats: intEnv("LIGHTNING_WALLET_PAY_DAY_MAX_SATS", 20_000, 1, 100_000_000),
});
const server = createServer({ requestTimeout: 90_000, headersTimeout: 10_000, maxHeaderSize: 8 * 1024 }, handler);
const port = String(env.PORT ?? "").trim() === "" ? 8080 : Number(env.PORT);
server.listen(port, env.HOST || "::", () => console.log(`[lightning-wallet] listening on ${server.address().port} (${network})`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
