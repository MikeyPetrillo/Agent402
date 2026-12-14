// The RPC hosts the chain-read tools may read, as named lists their
// definitions declare (`upstreamHosts: CHAIN_READ_HOSTS`) and the skill packs
// that run them spread into theirs (src/tools/skill-runner.js). Pure data: a
// list here never chooses a lane; scripts/test-source-outage-marks.js holds
// each equal to the lanes its kit walks, with the key set and without.

// src/tools/chain-kit.js's named reads (block-number, chain-info, block-info,
// erc721-owner, contract-code): every network's public lanes (PUBLIC_RPCS)
// and, with the key set, its keyed lane.
export const CHAIN_READ_HOSTS = Object.freeze(["ethereum-rpc.publicnode.com", "mainnet.base.org", "base-rpc.publicnode.com", "polygon-bor-rpc.publicnode.com", "arb1.arbitrum.io", "arbitrum-one-rpc.publicnode.com", "optimism-rpc.publicnode.com", "eth-mainnet.g.alchemy.com", "base-mainnet.g.alchemy.com", "polygon-mainnet.g.alchemy.com", "arb-mainnet.g.alchemy.com", "opt-mainnet.g.alchemy.com"]);

// src/tools/x402-kit.js's chain reads (usdc-balance, tx-status, gas-estimate,
// x402-verify): every chain's lanes (x402RpcLanes), keyless and keyed.
export const X402_READ_HOSTS = Object.freeze(["mainnet.base.org", "base-rpc.publicnode.com", "polygon-bor-rpc.publicnode.com", "arb1.arbitrum.io", "arbitrum-one-rpc.publicnode.com", "optimism-rpc.publicnode.com", "ethereum-rpc.publicnode.com", "forno.celo.org", "avalanche-c-chain-rpc.publicnode.com", "evm-rpc.sei-apis.com", "sei-evm-rpc.publicnode.com", "rpc.mainnet.arc.io", "base-mainnet.g.alchemy.com", "polygon-mainnet.g.alchemy.com", "arb-mainnet.g.alchemy.com", "opt-mainnet.g.alchemy.com", "eth-mainnet.g.alchemy.com", "celo-mainnet.g.alchemy.com", "avax-mainnet.g.alchemy.com", "sei-mainnet.g.alchemy.com", "arc-mainnet.g.alchemy.com", "robinhood-mainnet.g.alchemy.com"]);
