// Test preload for a booted server: the router's outside seller is a stub in
// this process, so a paid call to a route-execute tier runs through the real
// payment gates and the real router and buys from nobody. The seller answers
// `params.answer`. Loaded through NODE_OPTIONS --import, it rewrites the four
// lines of src/server.js that hand the router its resolver and its payer, and
// throws when one is not there.
import { registerHooks } from "node:module";

const NETWORKS = { base: "eip155:8453", solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", algorand: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", tempo: "eip155:4217" };
const WALLETS = { base: "0x" + "c1".repeat(20), tempo: "0x" + "c2".repeat(20), solana: "So11111111111111111111111111111111111111112", algorand: "A".repeat(58) };
globalThis.__routerSellerStub = {
  resolve: async (_task, { chain }) => [{ seller: `https://${chain}.seller.example`, slug: "x", url: `https://${chain}.seller.example/x`, route: "/x", method: "POST", price: "$0.004", networks: [NETWORKS[chain]], evidenceWallets: [WALLETS[chain]], provenPayTo: WALLETS[chain], settled: 60 }],
  pay: async (_url, { body, chain }) => ({ result: body?.answer, quote: { usd: 0.004 }, receipt: { transaction: "0xab" }, paidTo: WALLETS[chain], sellerInbound: 60 }),
  chains: () => Object.keys(NETWORKS),
};
const EDITS = [
  ["resolveExternal: resolveExternalSeller,", "resolveExternal: globalThis.__routerSellerStub.resolve,"],
  ["payExternal: (url, opts) => {", "payExternal: (url, opts) => { if (globalThis.__routerSellerStub) return globalThis.__routerSellerStub.pay(url, opts);"],
  ["externalEnabled: () => SOR_EXTERNAL_ENABLED,", "externalEnabled: () => true, spendingWalletStatus: () => null,"],
  ["externalChains: () => [...enabledEvmBuyerChains()", "externalChains: () => globalThis.__routerSellerStub ? globalThis.__routerSellerStub.chains() : [...enabledEvmBuyerChains()"],
];
registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (!url.endsWith("/src/server.js") || r.source == null) return r;
    let text = typeof r.source === "string" ? r.source : Buffer.from(r.source).toString("utf8");
    for (const [from, to] of EDITS) {
      if (text.split(from).length !== 2) throw new Error(`router-seller-preload: src/server.js does not hold this line once: ${from}`);
      text = text.replace(from, () => to);
    }
    return { ...r, source: text };
  },
});
