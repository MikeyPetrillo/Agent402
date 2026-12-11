// Testnet networks, as the seller index reads them. The index lists mainnet
// payments only: an open registry's listing offered only on testnets is
// skipped (itemHasMainnetAccept, src/x402-index.js), and a seller row whose
// every known network is a testnet is never stored, whatever path found the
// seller (a registration on /sell, the crawl, a registry). A row with no known
// network is kept: nothing says it is a testnet.
//
// Testnets by name (sepolia, testnet, devnet in the id) and by the ids that
// carry no such word.
export const TESTNET_NET_RE = /sepolia|testnet|devnet/i;
export const TESTNET_CAIP2 = new Set([
  "eip155:84532", // base sepolia
  "eip155:11155111", // ethereum sepolia
  "eip155:80002", // polygon amoy
  "eip155:421614", // arbitrum sepolia
  "eip155:11155420", // optimism sepolia
  // Testnet ids of later rails, none of which contain "sepolia"/"testnet"/
  // "devnet". Values per each chain's own isNetwork comment in src/market-page.js.
  "eip155:10143", // monad testnet
  "eip155:11142220", // celo sepolia
  "eip155:43113", // avalanche fuji
  "eip155:1328", // sei testnet (atlantic-2)
  "eip155:5042002", // arc testnet
  // Solana's CAIP-2 ids are genesis-hash prefixes, not labeled strings.
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", // solana devnet
  "solana:4uhcVJyU9pJkvQyS88uRDiswHXSRkY3z", // solana testnet
]);
// Algorand's CAIP-2 id is a genesis hash too: only the mainnet prefix is
// mainnet (the same prefix as CHAIN_PAGES.algorand.isNetwork, held equal by
// scripts/test-testnet-listings.js).
export const ALGORAND_MAINNET_PREFIX = "algorand:wGHE2Pwd";

/** Whether a network value names a testnet. A value that is not a string names nothing. */
export function isTestnetNetwork(n) {
  if (typeof n !== "string" || !n) return false;
  if (n.startsWith("algorand:")) return !n.startsWith(ALGORAND_MAINNET_PREFIX);
  return TESTNET_NET_RE.test(n) || TESTNET_CAIP2.has(n);
}

/** A tool row offered only on testnets: at least one known network, every one a testnet. */
export function testnetOnlyRow(t) {
  const nets = t && typeof t === "object" ? t.networks : null;
  if (!Array.isArray(nets) || !nets.length) return false;
  for (const n of nets) if (!isTestnetNetwork(n)) return false;
  return true;
}

/** The entry with its testnet-only rows dropped (the same object when there
 *  are none), and how many were dropped. */
export function dropTestnetOnlyRows(v) {
  if (!v || typeof v !== "object" || !Array.isArray(v.tools)) return { entry: v, dropped: 0 };
  let kept = null;
  for (let i = 0; i < v.tools.length; i++) {
    const t = v.tools[i];
    if (!testnetOnlyRow(t)) { if (kept) kept.push(t); continue; }
    kept ||= v.tools.slice(0, i);
  }
  if (!kept) return { entry: v, dropped: 0 };
  return { entry: { ...v, tools: kept }, dropped: v.tools.length - kept.length };
}

export const TESTNET_ONLY_ERROR = "every route this origin lists is offered only on testnet networks, and the index lists mainnet payments only; add a mainnet accept to your 402 and manifest, then register again";
