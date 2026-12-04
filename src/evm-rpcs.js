// Public RPCs for the EVM rails we settle on, read by the refund runner and by
// the settle path's on-chain proof. Overridable per chain via EVM_RPC_<id> or
// REFUND_RPC_<id> (e.g. REFUND_RPC_8453). Every default is an endpoint whose
// terms permit commercial use (src/rpc-terms.js); a chain with no such public
// default (Monad) reads the keyed Alchemy lane when ALCHEMY_API_KEY is set.
// EVM_RPC_BACKUPS are permitted lanes read after the keyed one (Monad's and
// Sei's second lanes, each cited in PERMITTED_RPC_SOURCES). A chain with none
// has no RPC: a caller refuses loudly rather than reading through a guessed
// endpoint.
import { PUBLICNODE_RPCS, ONFINALITY_RPCS, CHAIN_OWN_RPCS, alchemyRpcFor } from "./rpc-terms.js";

export const EVM_RPCS = {
  "eip155:8453": "https://mainnet.base.org",
  // polygon-rpc.com was shut off 2026-07-31 (probe: "tenant disabled", 403) and
  // was the ONLY Polygon RPC here, so every Polygon refund held unpaid.
  "eip155:137": "https://polygon-bor-rpc.publicnode.com",
  "eip155:42161": "https://arb1.arbitrum.io/rpc",
  "eip155:43114": PUBLICNODE_RPCS.avalanche,
  "eip155:10": PUBLICNODE_RPCS.optimism,
  "eip155:42220": "https://forno.celo.org",
  "eip155:1329": "https://evm-rpc.sei-apis.com",
  // Monad (eip155:143) has no public default whose terms permit commercial
  // use: it reads the keyed lane, then its backup (evmRpcFor below).
  // Robinhood Chain through PublicNode (probe 2026-11-24: chainId 0x1237).
  "eip155:4663": PUBLICNODE_RPCS.robinhood,
  // Arc mainnet public RPC (probe 2026-10-20: chainId 0x13b2, USDC at
  // 0x3600...0000 answers decimals() 6). Refund proof and settle chain proof.
  "eip155:5042": "https://rpc.mainnet.arc.io",
  // Ink mainnet public RPC (probe 2026-11-06: chainId 0xdef1, USDC at
  // 0x2D27...AEEd answers decimals() 6). rpc-qnd.inkonchain.com is the
  // second public host (EVM_RPC_57073 to switch). Its receipts are read at
  // the sequencer's head, whose pre-confirmations can be revoked.
  "eip155:57073": "https://rpc-gel.inkonchain.com",
  // BNB Chain through PublicNode, which serves eth_getLogs (the chain's own
  // public endpoint has it disabled, src/rpc-terms.js, and the settle proof
  // reads logs; probe 2026-12-04: chain id 56, an 8,960-block range answered).
  "eip155:56": PUBLICNODE_RPCS.bsc,
};

/** Permitted lanes read after the default and the keyed lane. OnFinality's
 *  public Monad endpoint is rate limited (a handful of reads a second), so it
 *  stands behind the keyed lane; Sei's PublicNode endpoint (probe 2026-11-24:
 *  chainId 0x531) stands behind the Sei default, and BNB Chain's own endpoint
 *  (no eth_getLogs) behind its default. */
export const EVM_RPC_BACKUPS = Object.freeze({
  "eip155:143": Object.freeze([ONFINALITY_RPCS.monad]),
  "eip155:1329": Object.freeze([PUBLICNODE_RPCS.sei]),
  "eip155:56": Object.freeze([CHAIN_OWN_RPCS.bsc]),
});

/** The RPC URL for an EVM network (CAIP-2), or null. */
export function evmRpcFor(network, env = process.env) {
  const n = String(network || "");
  if (!n.startsWith("eip155:")) return null;
  const id = n.split(":")[1];
  return (env[`EVM_RPC_${id}`] || env[`REFUND_RPC_${id}`] || EVM_RPCS[n] || alchemyRpcFor(n, env) || EVM_RPC_BACKUPS[n]?.[0] || "").trim() || null;
}

/** The lanes for a read that rests on the keyed lane whenever there is one
 *  (STOCK_TOKEN_RPC_BASIS in src/rpc-terms.js): with ALCHEMY_API_KEY set, the
 *  operator's overrides and the keyed lane only, never a PublicNode host; with
 *  no key, every permitted lane (the public default first). */
export function keyedOnlyRpcLanesFor(network, env = process.env) {
  const keyed = alchemyRpcFor(String(network || ""), env);
  const all = evmRpcLanesFor(network, env);
  if (!keyed) return all;
  const id = String(network).split(":")[1];
  const isPublicNode = (u) => { try { return /(^|\.)publicnode\.com$/i.test(new URL(u).hostname); } catch { return true; } };
  return [env[`EVM_RPC_${id}`], env[`REFUND_RPC_${id}`], keyed]
    .map((u) => String(u || "").trim()).filter((u, i, a) => u && a.indexOf(u) === i && !isPublicNode(u));
}

/** Every permitted lane for an EVM network: the operator's override, the
 *  public default, the keyed lane and the backups, each once. */
export function evmRpcLanesFor(network, env = process.env) {
  const n = String(network || "");
  if (!n.startsWith("eip155:")) return [];
  const id = n.split(":")[1];
  return [env[`EVM_RPC_${id}`], env[`REFUND_RPC_${id}`], EVM_RPCS[n], alchemyRpcFor(n, env), ...(EVM_RPC_BACKUPS[n] || [])]
    .map((u) => String(u || "").trim()).filter((u, i, a) => u && a.indexOf(u) === i);
}
