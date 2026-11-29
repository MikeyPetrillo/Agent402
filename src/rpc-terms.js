// Chain RPC endpoints and their terms of use. This server's payment
// verification, settlement proofs, refunds, revenue reads and ops scripts are
// commercial use, so they read only endpoints whose terms permit it: a keyed
// Alchemy lane (the account's plan), the PublicNode public endpoints and the
// other hosts in PERMITTED_RPC_SOURCES, each with the terms clause it rests on.
//
// NON_COMMERCIAL_RPC_HOSTS are public endpoints whose terms limit use to
// personal or non-commercial purposes, or bar production workloads. No code
// default names one; an operator may still set one through a variable (each
// reader's override), which is a deliberate choice outside the defaults.
// scripts/test-rpc-host-terms.js fails a default that names one anywhere in
// the shipped code and the ops scripts.
//
// Dependency-free.

/** Hosts whose terms bar commercial or production use (never a default). */
export const NON_COMMERCIAL_RPC_HOSTS = Object.freeze([
  "mainnet.optimism.io",            // OP Mainnet public RPC: personal, non-commercial use
  "rpc.monad.xyz",                  // Monad public RPC: personal, non-commercial; not for production
  "rpc2.monad.xyz",
  "rpc.mainnet.chain.robinhood.com", // Robinhood Chain public RPC: not for production or embedding
  "api.avax.network",               // Avalanche public API: personal, non-commercial terms
  "api.mainnet-beta.solana.com",    // Solana Foundation public RPC: no commercial use without approval
]);

/** PublicNode's public endpoints for the chains it serves. */
export const PUBLICNODE_RPCS = Object.freeze({
  base: "https://base-rpc.publicnode.com",
  ethereum: "https://ethereum-rpc.publicnode.com",
  polygon: "https://polygon-bor-rpc.publicnode.com",
  arbitrum: "https://arbitrum-one-rpc.publicnode.com",
  bsc: "https://bsc-rpc.publicnode.com",
  gnosis: "https://gnosis-rpc.publicnode.com",
  avalanche: "https://avalanche-c-chain-rpc.publicnode.com",
  optimism: "https://optimism-rpc.publicnode.com",
  robinhood: "https://robinhood-rpc.publicnode.com",
  sei: "https://sei-evm-rpc.publicnode.com",
  solana: "https://solana-rpc.publicnode.com",
});

/** OnFinality's public (keyless) endpoints, read as a backup lane only. */
export const ONFINALITY_RPCS = Object.freeze({
  monad: "https://monad-mainnet.api.onfinality.io/public",
});

/** Endpoint operators whose terms permit this server's own commercial use
 *  (payment verification, settlement proofs, refunds: our internal business,
 *  never a resold read), with the clause each rests on. A lane added to a
 *  chain on the strength of an operator's terms is added here with its source
 *  (scripts/test-rpc-host-terms.js reads the hosts). */
export const PERMITTED_RPC_SOURCES = Object.freeze([
  Object.freeze({
    hosts: /\.g\.alchemy\.com$/,
    operator: "Alchemy (keyed lane, the account's plan)",
    terms: "https://legal.alchemy.com/",
    clause: "Terms of Service v3.0 (effective 2026-11-12) section 2.1: use solely for your internal business purposes",
    read: "2026-11-23",
  }),
  Object.freeze({
    hosts: /(^|\.)publicnode\.com$/,
    operator: "PublicNode (Allnodes)",
    terms: "https://www.publicnode.com/terms",
    clause: "Automated Access: access by automated means for development and production purposes, no prior authorization required; no resale as a standalone RPC or data API service",
    read: "2026-11-24",
  }),
  Object.freeze({
    hosts: /^[a-z0-9-]+\.api\.onfinality\.io$/,
    operator: "OnFinality (public endpoints)",
    terms: "https://onfinality.io/terms",
    clause: "Terms (updated 2024-12-03) clause 5.1: Free Services are under these Terms; clause 6.1(a)(i): use for your own internal business purposes; 6.1(a)(iii): no resale or third-party access",
    read: "2026-11-24",
  }),
]);

/** What the stock token tools (stock-token-price's reads and the swap reader
 *  behind stock-token-history, src/tools/stock-token-kit.js and
 *  src/stock-swap-reader.js) rest on. They sell answers derived from chain
 *  reads (a price, daily bars), which sits close to PublicNode's bar on resale
 *  "as a standalone product, such as an RPC or data API service". So with
 *  ALCHEMY_API_KEY set (our hosted service) they read only the keyed lane (and
 *  an operator's own EVM_RPC_4663 / REFUND_RPC_4663), never a PublicNode host,
 *  and the public lane only on a server with no key (self-hosters, CI). The
 *  keyed lane's reads count against the "alchemy" daily ceiling like every
 *  call to that host (src/upstream-hard-caps.js, the fetch hook). */
export const STOCK_TOKEN_RPC_BASIS = Object.freeze({
  keyed: Object.freeze({
    operator: "Alchemy (keyed lane, the account's plan)",
    terms: "https://legal.alchemy.com/",
    clause: "Terms of Service v3.0 (effective 2026-11-12): section 1.5 defines End Users as those who use applications you provide or create using the Services; section 2.2(v) bars selling, reselling or leasing use of the Services themselves to a third party and section 2.2(ix) bars a product that competes with the Services. A token price and daily bars computed by our own code are an application's answers, not access to the Services or an RPC or node product.",
    read: "2026-11-28",
  }),
  public: Object.freeze({
    operator: "PublicNode (Allnodes), only on a server with no keyed lane",
    terms: "https://www.publicnode.com/terms",
    clause: "Automated Access permits automated production use; no resale of access to the Endpoints or such data as a standalone product, such as an RPC or data API service, without prior written consent",
    read: "2026-11-28",
  }),
});

/** What every paid tool's chain reads rest on, the stock token tools' rule
 *  made general (answerRpcLanes below). A paid answer computed from chain
 *  reads sits close to PublicNode's bar on resale "as a standalone product,
 *  such as an RPC or data API service", so with ALCHEMY_API_KEY set (our
 *  hosted service) no paid tool's answer is read from a PublicNode host: the
 *  chain's own public endpoint (CHAIN_OWN_RPCS, or a default already in a
 *  kit's list such as mainnet.base.org) and the keyed lane serve it. With no
 *  key (self-hosters, CI) a kit's list is unchanged. A shaped or decoded answer
 *  (a named read, event-logs, a token fact) is derived data and may read the
 *  keyed lane; a raw relay (evm-rpc, eth-call including its eth_getLogs,
 *  chain-storage) passes the node's own reply through, which is use of the
 *  Services themselves, so it never takes the keyed lane and, with the key
 *  set, never a PublicNode host: it reads the chain's own endpoint alone
 *  (src/tools/chain-kit.js rawRelayLanes). */
export const PAID_ANSWER_RPC_BASIS = Object.freeze({
  keyed: Object.freeze({
    operator: "Alchemy (keyed lane, the account's plan)",
    terms: "https://legal.alchemy.com/",
    clause: "Terms of Service v3.0 (effective 2026-11-12): section 1.5 defines an End User as a third party that uses or accesses applications you provide or create using the Services; section 2.1 licenses use of the Services solely for your internal business purposes; section 2.2(v) bars framing, mirroring, selling, reselling, renting or leasing use of the Services to a third party; section 2.2(ix) bars using the Services to develop or sell a competing product. A shaped answer our code computes is an application's answer; a raw relay of the node's reply is not, so raw relays never read this lane.",
    read: "2026-11-29",
  }),
  public: Object.freeze({
    operator: "PublicNode (Allnodes), only on a server with no keyed lane",
    terms: "https://www.publicnode.com/terms",
    clause: "Automated Access: access by automated means for development and production purposes, no prior authorization required. Blockchain data returned by the Endpoints may be used in your own applications and services, including displaying it to your users, but you may not resell access to the Endpoints or such data as a standalone product, such as an RPC or data API service, without prior written consent. The page states no effective date.",
    read: "2026-11-29",
  }),
  chainOwn: Object.freeze({
    operator: "The chain's core team (BNB Chain's bsc-dataseed, Gnosis's rpc.gnosischain.com, Base's mainnet.base.org, Arbitrum's arb1.arbitrum.io)",
    terms: "https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/json-rpc-endpoint/ and https://docs.gnosischain.com/tools/RPC%20Providers/ and https://docs.base.org/chain/network-information and https://docs.arbitrum.io/build-decentralized-apps/reference/node-providers",
    clause: "Published as free public endpoints with a rate limit (BNB Chain: 10K requests per 5 minutes, eth_getLogs disabled; Base: \"free, rate limited, and best effort\" and \"not suitable for production apps\"; Arbitrum One: \"useful for development and low-volume reads\" with no uptime, latency or rate-limit guarantees) or no SLA (Gnosis); no page states a resale or commercial-use restriction. Base's and Arbitrum's words are guidance on load and availability, not a bar on use: these endpoints serve shaped answers on a server with no keyed lane, and the raw relays (rawRelayLanes) with the key set, where a refusal is answered uncharged",
    read: "2026-11-29",
  }),
  // wallet-positions and wallet-pnl on the keyed lane: their own reading of
  // section 2.2(ix), recorded per tool (src/tools/wallet-portfolio-kit.js).
  walletTools: Object.freeze({
    operator: "Alchemy (keyed lane, the account's plan)",
    tools: Object.freeze(["wallet-positions", "wallet-pnl"]),
    terms: "https://legal.alchemy.com/",
    clause: "Terms of Service v3.0 (effective 2026-11-12) section 2.2(ix) bars using the Services to develop, commercialize, license or sell any product, service or technology that could compete with the Services. wallet-positions and wallet-pnl are an application's answers, not a balances, token or portfolio API: their reads are plain eth_call, eth_getLogs and receipt reads (no enhanced or portfolio API), each answer is pinned to one block and valued by our own code from Uniswap v3 pool state, decodes Aave v3 account data and Uniswap v3 positions itself, and wallet-pnl builds an average-cost ledger from transfers and swaps. Neither relays a node reply, and both stay off every third-party marketplace (they are not cleared for resale: src/resale-terms.js)",
    read: "2026-11-29",
  }),
});

/** The chain's own public endpoint for a token chain that has no other
 *  non-PublicNode default (PAID_ANSWER_RPC_BASIS.chainOwn). */
export const CHAIN_OWN_RPCS = Object.freeze({
  bsc: "https://bsc-dataseed.bnbchain.org",
  gnosis: "https://rpc.gnosischain.com",
});

/** Is `url` a PublicNode endpoint (the host, never a substring)? An
 *  unparsable URL counts as one, so it is never served. */
export function isPublicNodeRpc(url) {
  try { return /(^|\.)publicnode\.com$/i.test(new URL(String(url)).hostname); } catch { return true; }
}

/** The permitted source a URL's host rests on, or null. */
export function permittedRpcSource(url) {
  let host;
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return null; }
  return PERMITTED_RPC_SOURCES.find((s) => s.hosts.test(host)) || null;
}

/** Alchemy's network name per CAIP-2 chain (a keyed lane when ALCHEMY_API_KEY is set). */
export const ALCHEMY_NETWORKS = Object.freeze({
  "eip155:8453": "base-mainnet",
  "eip155:137": "polygon-mainnet",
  "eip155:42161": "arb-mainnet",
  "eip155:43114": "avax-mainnet",
  "eip155:10": "opt-mainnet",
  "eip155:42220": "celo-mainnet",
  "eip155:143": "monad-mainnet",
  "eip155:1329": "sei-mainnet",
  "eip155:4663": "robinhood-mainnet",
  "eip155:5042": "arc-mainnet",
  "eip155:57073": "ink-mainnet",
});

/** The keyed Alchemy URL for a CAIP-2 chain, or null without a key or a network. */
export function alchemyRpcFor(network, env = process.env) {
  const key = String(env.ALCHEMY_API_KEY || "").trim();
  const net = ALCHEMY_NETWORKS[String(network || "")];
  return key && net ? `https://${net}.g.alchemy.com/v2/${key}` : null;
}

/** Alchemy's network name for the chains a paid tool reads beyond the
 *  settlement chains (Ethereum, BNB Smart Chain, Gnosis). Kept apart from
 *  ALCHEMY_NETWORKS, which lists the chains this server settles on. */
export const ALCHEMY_ANSWER_NETWORKS = Object.freeze({
  ...ALCHEMY_NETWORKS,
  "eip155:1": "eth-mainnet",
  "eip155:56": "bnb-mainnet",
  "eip155:100": "gnosis-mainnet",
});

/** The lanes a paid tool's answer is read from (PAID_ANSWER_RPC_BASIS): with
 *  ALCHEMY_API_KEY set, `urls` without any PublicNode host, then the keyed lane
 *  for `network` (a CAIP-2 id) unless `keyed` is false; with no key, `urls`
 *  as given. Each lane once, in order. */
export function answerRpcLanes(urls, network, env = process.env, { keyed = true } = {}) {
  const list = (Array.isArray(urls) ? urls : []).map((u) => String(u || "").trim()).filter(Boolean);
  const key = String(env.ALCHEMY_API_KEY || "").trim();
  const net = ALCHEMY_ANSWER_NETWORKS[String(network || "")];
  const out = key ? [...list.filter((u) => !isPublicNodeRpc(u)), ...(keyed && net ? [`https://${net}.g.alchemy.com/v2/${key}`] : [])] : list;
  return out.filter((u, i, a) => a.indexOf(u) === i);
}

/** The keyed Alchemy Solana URL, or null without a key. */
export function alchemySolanaRpc(env = process.env) {
  const key = String(env.ALCHEMY_API_KEY || "").trim();
  return key ? `https://solana-mainnet.g.alchemy.com/v2/${key}` : null;
}

/** The default Solana JSON-RPC list: the keyed lane when set, then PublicNode. */
export function defaultSolanaRpcs(env = process.env) {
  return [alchemySolanaRpc(env), PUBLICNODE_RPCS.solana].filter(Boolean);
}

/** Does `url` name an endpoint whose terms bar commercial use? */
export function isNonCommercialRpc(url) {
  let host;
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return false; }
  return NON_COMMERCIAL_RPC_HOSTS.includes(host);
}
