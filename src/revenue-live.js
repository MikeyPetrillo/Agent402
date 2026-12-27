// Live consolidated revenue view — one page instead of three explorer tabs.
//
// /api/revenue (JSON) + /revenue (HTML) read, server-side and best-effort,
// every rail's wallet balance and the recent inbound stablecoin transfers:
// Base / Polygon / Arbitrum / Robinhood Chain via public-RPC eth_getLogs
// (same approach as scripts/revenue-scan.js), Solana via
// an owner's token accounts (src/solana-token-accounts.js). Results are cached for 60s so a page refresh is
// instant and public RPCs see at most one scan a minute; a flaky chain shows
// "unavailable" for that rail instead of breaking the page. Balances and
// transfers are public on-chain data — this page just saves the tab-cycling.
import { isHostedService } from "./operator-identity.js";
import { minOf, pushAll } from "./spread-safe.js";
import { readJsonCapped, RPC_SCAN_MAX_BYTES } from "./capped-body.js";
import { dataRoot } from "./data-root.js";
import { tempoSelfRecipient, tempoDiscoveryInfo } from "./mpp-tempo.js";
import { tempoTokenLabel } from "./tempo-currencies.js";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { createJsonDocument } from "./json-document.js";
import { trackStoreReady, leased } from "./state-db.js";
import { blocksForSeconds, blockTimeChanges, refreshBlockMs } from "./chain-block-time.js";
import { rpcHeaderReader } from "./block-clock.js";
import { ownEvmWalletsFrom, ownSolanaDefault } from "./own-wallet-list.js";
import { standingBand } from "./standing.js";
import { join } from "node:path";
import { ONFINALITY_RPCS, PUBLICNODE_RPCS } from "./rpc-terms.js";
import { ledgerShell, ledgerFooterCompact, codeBlock, sepRowCss } from "./ledger-chrome.js";
import { RAILS, RAILS_AMP, GATED_RAILS, liveRails, railKey, chainDisplayName, isRetiredNetwork, RETIRED_RAILS_PRESENTATION, RETIRED_NETWORKS_KEY, RETIRED_NETWORKS_LABEL } from "./rails.js";
import { onGatedRailOffered } from "./gated-rails.js";
import { BNB_CAIP2, bnbToken } from "./bnb-rail.js";
import { unitsToUsd } from "./rail-decimals.js";
import { REVENUE_RANGE_PRESETS, REVENUE_RANGE_PRESET_LABELS, windowLabel } from "./revenue-range.js";
// Pure, main-guarded helpers shared with the daily scanners — one
// classification rule everywhere: a transfer is external revenue only if the
// payer isn't one of OUR wallets (canary/test burners) AND the amount is a
// plausible per-call price. Internal test money is shown but never counted.
import { usdcDeltaForOwner, payerFromMeta, isExternalPayment } from "../scripts/revenue-scan-solana.js";
import { cdpSql, cdpConfigured } from "./tools/cdp-kit.js";
import { redactSecrets } from "./tools/redact.js";

// Every string in this module that can reach /api/revenue goes through here.
//
// The rail scanners put upstream failure text straight into `rail.error`, and
// /api/revenue is unauthenticated. Eleven of the RPC endpoints they walk carry
// ALCHEMY_API_KEY in the URL PATH, and an upstream can echo its request back in
// an error body - which is exactly how the key reached the public
// /api/leaderboard body in the 2026-08-18 leak. leaderboard.js, mpp-leaderboard
// .js, solana-leaderboard.js and tempo-transfers.js all redact for that reason;
// this module was the one public error surface that did not.
//
// Redact first, THEN truncate: slicing first can cut a secret in half and leave
// a matchable prefix that the redactor no longer recognises.
export const pubErr = (e, max = 120) => redactSecrets(String(e?.message || e)).slice(0, max);

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const USDC_SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// Same envs (and defaults) as scripts/revenue-scan{,-solana}.js.
export const MAX_CALL_USD = parseFloat(process.env.MAX_CALL_USD || "0.75");
// Audited 2026-08-30: our own payTo addresses were absent from all four sets
// below. They are RECEIVERS, so a payer-classification set arguably need not
// carry them, and none has ever appeared as a payer - checked against both the
// ledger and telemetry before adding. They are listed anyway because a
// self-payment counted as external REVENUE is the error nobody would spot, and
// the belt costs one string per chain.
//
// The same audit found two wallets that PAY and were also absent, which is not
// cosmetic: 0xaF13AA07… is the Tempo upstream buyer (it pays external MPP
// sellers) and 0x130Ce484… is the Tempo subscription gas sponsor. Neither has
// ever bought from us, so nothing was miscounted - but a payer missing from
// this set books our own spend as somebody else's revenue, and both addresses
// live only inside Railway keys with no _ADDRESS variable, so nothing in the
// tree could have told you they existed. Derived from the keys, not guessed.
const OWN_EVM_IN_USE = ownEvmWalletsFrom(process.env, { server: true });
export const OUR_EVM_WALLETS = new Set(
  // Canary/burner EVM addresses (public; keys live only in CI). Rotated
  // 2026-07-17: 0xfeda7403… retired (drained), 0x902dcf34… is the current
  // burner. 0x77065d81… is the Base x402 SPENDING wallet (X402_UPSTREAM_BUYER_ADDRESS
  // on Railway) — its sweeps to the treasury are internal moves, never revenue.
  // All listed so historical AND ongoing self-flows stay internal.
  // 0x24e6a249… is the operator's AgentCore/Privy embedded TEST wallet (confirmed
  // 2026-08-20) — the buyer in the AgentCore Payments validation runs. Its
  // buys are self-funded test traffic on every chain it pays from, never
  // revenue (its first Tempo MPP buy classified external for a day because
  // tempo settles carried no payer; both halves fixed the same day).
  // 0x80665a36… is the operator's Circle Gateway TEST buyer: it pays our own
  // gateway-batched route from a Gateway deposit, so its buys are internal.
  // 0x606fe24f… is the paid canary's MPP session wallet.
  // The addresses live in src/own-wallet-list.js, shared with the scans.
  // OUR_WALLETS replaces the committed list; OUR_WALLETS_EXTRA adds to
  // whichever is in use (ownEvmWalletsFrom).
  OWN_EVM_IN_USE.wallets
);
if (OWN_EVM_IN_USE.dropped) console.warn(`[revenue-live] OUR_WALLETS_EXTRA: ${OWN_EVM_IN_USE.dropped} entr${OWN_EVM_IN_USE.dropped === 1 ? "y is" : "ies are"} not a 0x address of 40 hex characters and ${OWN_EVM_IN_USE.dropped === 1 ? "was" : "were"} dropped`);
// Default = the canary's Solana burner (public address; the key lives only
// in CI secrets) — its daily $0.05 self-buys are internal, not revenue.
export const OUR_SOLANA_WALLETS = new Set(
  // The third entry is the Solana spending wallet (route-execute's upstream
  // payer; its public address, derived from SOLANA_UPSTREAM_BUYER_KEY).
  (process.env.OUR_SOLANA_WALLETS || ownSolanaDefault(process.env))
    .split(",").map((s) => s.trim()).filter(Boolean)
);
// Same convention for Stellar: the canary burner's public address is committed;
// extend via env (comma-separated) if other internal wallets settle here.
export const OUR_STELLAR_WALLETS = new Set(
  (process.env.OUR_STELLAR_WALLETS || "GBA2DDJ4KQXQCGNB7RUU5I2BK5SXROJFUNZV7EZ4XUS7RXFOXEPNY6O4,GDNJXCKW7ZM7GEEVP674TWPU26YJNBQ2FI4ZIPRKTPTNUEJMDHFJWWRL")
    .split(",").map((s) => s.trim()).filter(Boolean)
);
// Same convention for Algorand: the canary burner's public address is
// committed; extend via env (comma-separated) if other internal wallets
// settle here.
export const OUR_ALGORAND_WALLETS = new Set(
  // ZKFACA… = the CI canary burner; W4GZHN36… = the AVM SPENDING wallet
  // (ALGORAND_UPSTREAM_BUYER_MNEMONIC's address, verified on-chain as the
  // sender of settle 6TLUWU6R…MKAQ — positive provenance, never inferred).
  (process.env.OUR_ALGORAND_WALLETS || "ZKFACAZATPUUYUXVVVE7QWMMZTSMLGQVA4G4QKW7D2UI7FCIFE3QB2SHRE,W4GZHN36X35LGSJTTLNZNFPGSSBLMJKFLCMZK4NBLQGUS6PYPPCDB67UOE,C7IIHG7SPLPZ5H7ZT6HW3UV2OQMQQE6Y2HBNGZXSLRJULE42BEE2OY2XIE")
    .split(",").map((s) => s.trim()).filter(Boolean)
);

// Chain read-config. Stablecoin contracts mirror scripts/revenue-scan.js;
// span ≈ a few hours of blocks so "recent inbound" stays a cheap filtered read.
// Base's span is TIME (spanSeconds, 30,000 blocks at its original 2 s), read
// as a block count at the live block time (src/chain-block-time.js), so the
// window covers the same hours before and after its Denim upgrade (200 ms).
export const EVM = {
  base: {
    label: "Base", asset: "USDC", spanSeconds: 60_000,
    get span() { return blocksForSeconds("base", this.spanSeconds); },
    token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://base-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://mainnet.base.org", "https://base-rpc.publicnode.com",
    ],
    explorer: (a) => `https://basescan.org/address/${a}#tokentxns`,
    tx: (h) => `https://basescan.org/tx/${h}`,
  },
  polygon: {
    label: "Polygon", asset: "USDC", span: 20000,
    token: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
    // Alchemy first (reliable getLogs); free RPCs fail on historical queries.
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://polygon-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://polygon-bor-rpc.publicnode.com",
    ],
    explorer: (a) => `https://polygonscan.com/address/${a}#tokentxns`,
    tx: (h) => `https://polygonscan.com/tx/${h}`,
  },
  arbitrum: {
    label: "Arbitrum", asset: "USDC", span: 90000,
    token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://arb-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com",
    ],
    explorer: (a) => `https://arbiscan.io/address/${a}#tokentxns`,
    tx: (h) => `https://arbiscan.io/tx/${h}`,
  },
  monad: {
    // Monad L1, chain 143. Native Circle USDC. Fast blocks (~0.5s), so a wide
    // span keeps the daily canary settle inside the "recent inbound" window;
    // Alchemy natively serves Monad (monad-mainnet.g.alchemy.com) for the
    // balance read + getAssetTransfers. Monad's public RPC is not used (its
    // terms are personal, non-commercial: src/rpc-terms.js); OnFinality's
    // keyless lane (permitted, src/rpc-terms.js) is the second one, the same
    // pair the payment verifier reads (src/evm-rpcs.js).
    label: "Monad", asset: "USDC", span: 200000,
    token: "0x754704bc059f8c67012fed69bc8a327a5aafb603",
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://monad-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      ONFINALITY_RPCS.monad,
    ],
    explorer: (a) => `https://monadscan.com/address/${a}#tokentxns`,
    tx: (h) => `https://monadscan.com/tx/${h}`,
  },
  celo: {
    // Celo L2, chain 42220. Native Circle USDC. ~1s blocks, so 100k blocks
    // ≈ 28h keeps the daily canary settle inside the "recent inbound" window;
    // Alchemy natively serves Celo (celo-mainnet.g.alchemy.com), with the
    // cLabs-operated public forno RPC as fallback.
    label: "Celo", asset: "USDC", span: 100000,
    token: "0xceba9300f2b948710d2653dd7b07f33a8b32118c",
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://celo-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://forno.celo.org",
    ],
    explorer: (a) => `https://celoscan.io/address/${a}#tokentxns`,
    tx: (h) => `https://celoscan.io/tx/${h}`,
  },
  avalanche: {
    // Avalanche C-Chain, native Circle USDC. ~2s blocks → 50k ≈ 28h window.
    label: "Avalanche", asset: "USDC", span: 50000,
    token: "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://avax-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://avalanche-c-chain-rpc.publicnode.com",
    ],
    explorer: (a) => `https://snowtrace.io/address/${a}`,
    tx: (h) => `https://snowtrace.io/tx/${h}`,
  },
  sei: {
    // Sei (pacific-1), native Circle USDC — NOT Noble's IBC token. ~0.4s
    // blocks → 250k ≈ 28h. No Alchemy lane; the Sei Foundation + publicnode
    // RPCs both serve getLogs over chunked ranges.
    // sei-apis caps eth_getLogs ranges at ~2,000 blocks (verified 2026-07-28:
    // a 1,900-block query succeeds where the scan's old 8,929-block chunks
    // were rejected EVERYWHERE - the 28/28 failure was range-cap, not egress).
    // 40000 blocks ≈ 4.4h at 0.4s; the lastInbound carry-forward persists any
    // settle the 10-minute refresh cadence sees, so daily-canary proof holds.
    label: "Sei", asset: "USDC", span: 40000, chunkBlocks: 1900,
    token: "0xe15fc38f6d8c56af07bbcbe3baf5708a2bf42392",
    // Relay-first when configured: evm-rpc.sei-apis.com errors every getLogs
    // from Railway's egress IPs (28/28 windows, 2026-07-28) while serving
    // residential clients fine, and publicnode archive-gates getLogs. The
    // Cloudflare relay (workers/sei-rpc-relay) moves the egress to CF's range.
    rpcs: [
      ...(process.env.SEI_RELAY_URL && process.env.SEI_RELAY_TOKEN
        ? [{ url: process.env.SEI_RELAY_URL.replace(/\/+$/, ""), headers: { Authorization: `Bearer ${process.env.SEI_RELAY_TOKEN}` } }]
        : []),
      "https://evm-rpc.sei-apis.com", "https://sei-evm-rpc.publicnode.com",
    ],
    explorer: (a) => `https://seiscan.io/address/${a}?chain=pacific-1`,
    tx: (h) => `https://seiscan.io/tx/${h}?chain=pacific-1`,
  },
  optimism: {
    // Optimism (OP mainnet, chain 10), native Circle USDC. ~2s blocks → 10.8k ≈ 6h.
    label: "Optimism", asset: "USDC", span: 10800,
    token: "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
    // Alchemy first (reliable getLogs, same rule as Polygon/Arbitrum);
    // publicnode archive-gates historical getLogs; the OP Mainnet public RPC
    // is not used (its terms are personal, non-commercial: src/rpc-terms.js).
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://opt-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://optimism-rpc.publicnode.com",
    ],
    explorer: (a) => `https://optimistic.etherscan.io/address/${a}#tokentxns`,
    tx: (h) => `https://optimistic.etherscan.io/tx/${h}`,
  },
  arc: {
    // Arc mainnet (chain 5042), native USDC (the ERC-20 interface at
    // 0x3600...0000). ~0.5 s blocks (measured 2026-10-20), so 40k blocks is
    // about 5.5 h; the public RPC refuses getLogs ranges of 10k blocks, so the
    // scan reads in 4,900-block chunks.
    label: "Arc", asset: "USDC", span: 40000, chunkBlocks: 4900,
    // The treasury held no Arc USDC before this block (archive balanceOf is 0
    // at every earlier height), so no scan reads below it: the ledger starts
    // here and lifts an older cursor to it, and the window scan stops here.
    fromBlock: 27_000_000,
    token: "0x3600000000000000000000000000000000000000",
    // Alchemy first when the key is set (the network must be enabled on the
    // Alchemy app; a not-enabled network falls through to the public RPC),
    // then Arc's public RPC, which rate-limits sustained reads.
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://arc-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://rpc.mainnet.arc.io",
    ],
    explorer: (a) => `https://explorer.arc.io/address/${a}?tab=token_transfers`,
    tx: (h) => `https://explorer.arc.io/tx/${h}`,
  },
  ink: {
    // Ink (OP Stack L2, chain 57073), native Circle USDC. 1 s blocks
    // (measured 2026-11-06). rpc-qnd caps getLogs at 10,000 blocks and
    // rpc-gel at 1,000, so the scan reads 9,000-block chunks from rpc-qnd
    // first. The treasury was never offered Ink before this block, so no
    // scan reads below it. Each live refresh reads one balance and the
    // window's transfer logs (12 reads for its 100,000-block window, about
    // 28 hours at 1 s blocks); each ledger tick reads the tail since its
    // cursor; with ALCHEMY_API_KEY those go to the keyed lane first.
    caip2: "eip155:57073",
    label: "Ink", asset: "USDC", span: 100000, chunkBlocks: 9000,
    fromBlock: 60_400_000,
    token: "0x2D270e6886d130D724215A266106e6832161EAEd",
    // Alchemy first when the key is set (the network must be enabled on the
    // Alchemy app; a not-enabled network falls through to the public RPCs).
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://ink-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://rpc-qnd.inkonchain.com", "https://rpc-gel.inkonchain.com",
    ],
    explorer: (a) => `https://explorer.inkonchain.com/address/${a}?tab=token_transfers`,
    tx: (h) => `https://explorer.inkonchain.com/tx/${h}`,
  },
  robinhood: {
    // Measured ~0.15s blocks (not the 2s Orbit default) — 30k blocks was only
    // ~76 real minutes; 600k ≈ 25h so the daily canary settle stays visible.
    label: "Robinhood Chain", asset: "USDG", span: 600000,
    token: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://robinhood-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      "https://robinhood-rpc.publicnode.com",
    ],
    explorer: (a) => `https://robinhoodchain.blockscout.com/address/${a}?tab=token_transfers`,
    tx: (h) => `https://robinhoodchain.blockscout.com/tx/${h}`,
  },
};

// Read-config for gated rails (src/rails.js GATED_RAILS). Inert while the rail
// is gated: it is not in EVM, so the live read, the revenue ledger, the
// seller leaderboard and the in-flight cover never scan it and a boot costs
// nothing. It joins EVM once the rail is in RAILS (graduated) or in the live
// offer (src/gated-rails.js), and every reader picks it up from there.
// Arc and Ink started here and graduated into EVM. `decimals` is named only
// where the token's is not 6 (logUsd and the balance read it).
export const GATED_EVM = {
  bnb: {
    // BNB Chain, the dollar token the rail is offered in (src/bnb-rail.js).
    // ~0.45 s blocks (measured 2026-12-04), so 200,000 blocks is about 25 h;
    // PublicNode answered an 8,960-block getLogs range. The treasury was
    // never offered this chain before the floor block, so no scan reads below it.
    caip2: BNB_CAIP2,
    label: "BNB Chain", asset: bnbToken().symbol, decimals: bnbToken().decimals, span: 200_000, chunkBlocks: 8_900,
    fromBlock: 137_400_000,
    token: bnbToken().asset,
    rpcs: [
      ...(process.env.ALCHEMY_API_KEY ? [`https://bnb-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`] : []),
      PUBLICNODE_RPCS.bsc,
    ],
    explorer: (a) => `https://bscscan.com/address/${a}#tokentxns`,
    tx: (h) => `https://bscscan.com/tx/${h}`,
  },
};
/** A Transfer log's value in dollars, in the decimals of `c`'s token (an EVM
 *  read-config: 6 unless it names its own). */
export const logUsd = (l, c) => unitsToUsd(BigInt(l?.data && l.data !== "0x" ? l.data : "0x0").toString(), c?.decimals ?? 6);
// NODE_ENV=test seam: one synthetic gated read-config (JSON map), so a suite can
// rehearse an offer after every real rail has graduated. Never read in production.
if (process.env.NODE_ENV === "test" && process.env.REVENUE_TEST_GATED_EVM) Object.assign(GATED_EVM, JSON.parse(process.env.REVENUE_TEST_GATED_EVM));
/** Move a gated rail's read-config into EVM (once). */
// When a read-config last became active in this process: a snapshot still
// missing that rail a grace period later reads stale (revenueSnapshotFreshness).
let railsChangedAt = 0;
// The live snapshot's injectable scan, shared store, lease and clock (tests
// replace them with _setRevenueSnapshotDepsForTest).
const snapDeps = { scan: null, store: undefined, lease: null, now: () => Date.now(), refreshDeadlineMs: null };
function activateGatedEvm(caip2) {
  for (const [key, cfg] of Object.entries(GATED_EVM)) {
    if (cfg.caip2 === caip2 && !EVM[key]) { EVM[key] = cfg; railsChangedAt = snapDeps.now(); }
  }
}
for (const r of RAILS) activateGatedEvm(r.caip2);
onGatedRailOffered(activateGatedEvm);
// Fallback matters: the card's per-tx decodes and the all-time ledger's
// backfill share these endpoints, and the public mainnet-beta RPC 429s under
// that contention - without a second lane the card loses its amount/external
// tags whenever the ledger is paging. Same list + env override as
// scripts/revenue-scan-solana.js.
// Alchemy first when the key is set (same key as the EVM rails) - it serves
// Solana JSON-RPC from a datacenter-reachable endpoint, so the balance read
// stops timing out against the rate-limited public RPCs. The publics stay as
// fallbacks (rpcCall walks the list on error/timeout). The list now lives in
// src/solana-history-rpc.js, which also routes getTransaction (an immutable
// read by signature) public-first with the keyed lane behind it.
import { SOLANA_RPCS, solanaHistoryRead } from "./solana-history-rpc.js";
import { SOLANA_ACTIVITY_STATE_VERSION, SOLANA_ACTIVITY_MAX_ENTRIES } from "./solana-activity-store.js";
import { setEvmActivityUidBlocks } from "./evm-activity-store.js";
import { REVENUE_SNAPSHOT_TTL_MS, revenueSnapshotCadence, revenueLedgerCadence } from "./refresh-cadence.js";
import { registerMemoryStore } from "./memory-stores.js";
import { STYLE_OPEN } from "./style-hash.js";
import { tokenAccountsByOwner } from "./solana-token-accounts.js";
export { SOLANA_RPCS };

// Stellar/Algorand REST endpoints. Alchemy doesn't serve these chains, so each
// keeps a public primary plus a second independent provider (both verified
// live), walked on error/timeout. Comma-separated env overrides let ops drop in
// a keyed/dedicated RPC with no code change - "plenty of RPCs" on tap.
export const STELLAR_HORIZON_URLS = (process.env.STELLAR_HORIZON_URLS ||
  "https://horizon.stellar.org,https://horizon.stellar.lobstr.co"
).split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
export const ALGORAND_ALGOD_URLS = (process.env.ALGORAND_ALGOD_URLS ||
  "https://mainnet-api.algonode.cloud,https://mainnet-api.4160.nodely.dev"
).split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
export const ALGORAND_INDEXER_URLS = (process.env.ALGORAND_INDEXER_URLS ||
  "https://mainnet-idx.algonode.cloud,https://mainnet-idx.4160.nodely.dev"
).split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);

// Nodely 403s Railway's shared egress IP outright (verified in-container
// 2026-07-16: both hostnames, any User-Agent — an IP-level block, and BOTH
// direct bases above are the same provider, so the walk cannot recover from
// prod). When the ALGORAND_RELAY_URL + ALGORAND_RELAY_TOKEN pair is set
// (workers/algorand-relay/ — same CF Worker pattern as the Sei RPC
// relays), the relay is walked FIRST; the direct bases stay in the list for
// local/dev runs and as insurance if the block is ever lifted.
const ALGORAND_RELAY_URL = (process.env.ALGORAND_RELAY_URL || "").trim().replace(/\/+$/, "");
const ALGORAND_RELAY_TOKEN = (process.env.ALGORAND_RELAY_TOKEN || "").trim();
const algorandRelayEntry = (kind) =>
  ALGORAND_RELAY_URL && ALGORAND_RELAY_TOKEN
    ? [{ url: `${ALGORAND_RELAY_URL}/${kind}`, headers: { Authorization: `Bearer ${ALGORAND_RELAY_TOKEN}` } }]
    : [];
export const ALGORAND_ALGOD_BASES = [...algorandRelayEntry("algod"), ...ALGORAND_ALGOD_URLS];
export const ALGORAND_INDEXER_BASES = [...algorandRelayEntry("idx"), ...ALGORAND_INDEXER_URLS];

// GET JSON across a list of bases, walking to the next on any failure
// (network / timeout / non-2xx). A base is a plain URL string or
// { url, headers } — the object form exists for the Cloudflare relay entries,
// which need a Bearer token. Returns the first success (or the last failure)
// as { ok, status, json, base }. The 10s default deadline (up from 6s) is
// deliberate: these public endpoints are slow-but-working from Railway's
// datacenter IP, not dead, and the short timeout was the main cause of the
// "unreachable" flapping. okStatuses lets a caller treat e.g. 404 (Algorand
// fresh-wallet, no ASA opt-in) as a valid non-error response.
export async function getJsonAcross(bases, path, { timeoutMs = 10000, okStatuses = [] } = {}) {
  let last = { ok: false, status: 0, json: null, base: null, error: "no endpoints" };
  for (const entry of bases) {
    const base = typeof entry === "string" ? entry : entry?.url;
    const headers = typeof entry === "string" ? undefined : entry?.headers;
    if (!base) continue;
    try {
      const res = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok || okStatuses.includes(res.status)) {
        let json = null;
        try { json = await readJsonCapped(res); } catch { /* an ok-status body may be empty (404) */ }
        return { ok: true, status: res.status, json, base };
      }
      last = { ok: false, status: res.status, json: null, base, error: `HTTP ${res.status}` };
    } catch (e) {
      last = { ok: false, status: 0, json: null, base, error: pubErr(e, 120) };
    }
  }
  return last;
}

export const pad = (a) => "0x" + "0".repeat(24) + a.toLowerCase().replace(/^0x/, "");

// Entries are plain URL strings, or { url, headers } for endpoints that need
// auth (the Sei relay's Bearer token) — same convention as the Algorand
// relay's getJsonAcross entries.
/** True for an RPC answer that says "slow down" ("rate limit", "too many
 *  requests", HTTP 429). Matched on the words, not on code -32005, which some
 *  providers also use for a result-size cap that a narrower range fixes.
 *  Retrying a rate limit at once only extends it. */
export function isRateLimitError(e) {
  const msg = String(e?.message || e || "");
  return /rate.?limit|too many requests|HTTP 429/i.test(msg);
}

// `deadline` (epoch ms, optional) bounds the whole call across lanes: each lane
// waits at most the time left, and no lane starts once it has passed.
export async function rpcCall(urls, method, params, timeoutMs = 5000, { deadline } = {}) {
  let lastErr;
  const failures = [];
  for (const entry of urls) {
    const url = typeof entry === "string" ? entry : entry.url;
    const extraHeaders = typeof entry === "string" ? {} : entry.headers || {};
    const left = Number.isFinite(deadline) ? deadline - Date.now() : timeoutMs;
    if (left <= 0) { failures.push(`${laneName(entry)}: deadline passed`); break; }
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...extraHeaders },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, left)),
      });
      const j = await readJsonCapped(r, RPC_SCAN_MAX_BYTES, { background: true });
      if (j.result !== undefined) return j.result;
      lastErr = new Error(JSON.stringify(j.error ?? j).slice(0, 120));
    } catch (e) {
      lastErr = e;
    }
    // Remember WHICH lane said what. Reporting only the last failure means the
    // error you see comes from the least-capable fallback, which actively
    // misleads: every Sei outage surfaced as publicnode's "Archive requests
    // require a personal token", so it read as an entitlement problem on a
    // chain whose relay and primary were both fine and had merely blipped.
    // Hours went into the wrong lane because of that one string.
    failures.push(`${laneName(entry)}: ${describeError(lastErr)}`);
  }
  // Name every lane that failed, in order tried, so the primary's reason is
  // visible instead of being buried under the last fallback's.
  const err = new Error(`all ${urls.length} RPCs failed - ${failures.join(" | ")}`);
  err.lanes = failures;
  throw err;
}

/**
 * An error, described well enough to act on.
 *
 * Node flattens EVERY network-level failure to the bare string "fetch failed"
 * and hangs the real reason on `err.cause`. A DNS failure and a refused
 * connection are byte-identical without it. Logging only the message is how a
 * fixable defect gets written off as a transient blip: the field that names it
 * is discarded one line before it is printed.
 *
 * Dual-stack hosts (most of these RPCs sit behind Cloudflare with both A and
 * AAAA) fail via AggregateError, whose wrapper carries no code at all - so the
 * per-address branch is what distinguishes "IPv6 is unroutable from here" from
 * "the host is down", which are very different fixes.
 */
export function describeError(err) {
  const msg = redactSecrets(String(err?.message || err)).slice(0, 90);
  const cause = err?.cause;
  if (Array.isArray(cause?.errors) && cause.errors.length) {
    const subs = cause.errors.slice(0, 3)
      .map((e) => [e?.code, e?.address && `@${e.address}`].filter(Boolean).join(""))
      .filter(Boolean);
    if (subs.length) return `${msg} [all addresses failed: ${subs.join(" | ")}]`;
  }
  if (cause?.code || cause?.syscall) {
    const bits = [cause.code, cause.syscall && `syscall=${cause.syscall}`,
      cause.address && `address=${cause.address}`, cause.port && `port=${cause.port}`].filter(Boolean);
    return `${msg} [${bits.join(" ")}]`;
  }
  return msg;
}

/** Host-only label for an RPC entry: enough to identify the lane, never the
 *  token that may be embedded in the URL or its auth header. */
function laneName(entry) {
  const url = typeof entry === "string" ? entry : entry?.url || "?";
  try { return new URL(url).host; } catch { return "rpc"; }
}

// One eth_getLogs over the whole span trips free-RPC range/"archive" caps
// (that's an RPC-provider upsell, not a real constraint), so the transfer
// scan walks BACKWARD from the head in chunks — newest first, early stop once
// 8 transfers are in hand, hard 12s budget. Chunks are capped at 9,000 blocks
// (Alchemy rejects getLogs ranges over 10k on some chains — Robinhood,
// verified 2026-07-08) with a minimum of 4. A failed chunk is a partial
// window, never an error: the balance (a cheap head read) stays up and the
// card says the scan was partial instead of parroting vendor text.
//
// RESUME. A scan keeps what it read: the newest block it covered (`head`),
// the lowest block down to which it read every block (`lo`) and every
// transfer in [lo, head] (at most WINDOW_STATE_ROWS, lo raised to match). The
// next scan of the same wallet and token, in this process or after a restart
// (the state is a stored document, see windowScanStore below), reads only the
// blocks after `head` plus a reorg overlap (WINDOW_REORG_SECONDS of blocks,
// re-read and replacing what was kept there), drops what the window has slid
// past, and reads further down only while fewer than 8 transfers are known
// and the window reaches lower. The eight it reports are the newest eight in
// the window either way, so a resumed scan answers what a full scan answers.
// Anything that does not fit (another wallet or token, a head behind the
// stored one, a gap wider than the window, a head read that failed) is a full
// scan, as before.
export const WINDOW_REORG_SECONDS = 600;
const WINDOW_STATE_VERSION = 1;
const WINDOW_STATE_ROWS = 32;
const RECENT_ROWS = 8;
// The same order a full scan reports: newest block first, then log index.
const byChainDesc = (a, b) => b.block - a.block || a.logIndex - b.logIndex;
const rowFromLog = (l, c) => ({
  block: parseInt(l.blockNumber, 16), logIndex: parseInt(l.logIndex ?? "0x0", 16) || 0,
  usd: logUsd(l, c),
  from: l.topics?.[1] ? ("0x" + l.topics[1].slice(-40)).toLowerCase() : null,
  hash: l.transactionHash,
});
/** The window a scan of `latest` covers: its chunks and its lowest block. */
export function recentWindowPlan(c, latest) {
  const LOG_CHUNKS = Math.max(4, Math.ceil(c.span / (c.chunkBlocks || 9000)));
  const chunk = Math.ceil(c.span / LOG_CHUNKS);
  const floor = Number.isFinite(c.fromBlock) ? c.fromBlock : 0;
  let windows = 0;
  for (let i = 0; i < LOG_CHUNKS; i++) { const to = latest - i * chunk; if (to <= 0 || to < floor) break; windows++; }
  return { LOG_CHUNKS, chunk, floor, windows, lowest: Math.max(0, floor, latest - LOG_CHUNKS * chunk + 1) };
}
/** Whether a stored window state can seed a scan of this wallet and token at `latest`. */
export function windowStateUsable(st, c, wallet, latest) {
  return !!(st && st.v === WINDOW_STATE_VERSION && st.wallet === String(wallet || "").toLowerCase()
    && st.token === String(c.token).toLowerCase() && Number.isFinite(st.head) && Number.isFinite(st.lo)
    && st.lo <= st.head + 1 && st.head <= latest && Array.isArray(st.rows)
    && st.rows.every((r) => r && Number.isFinite(r.block) && r.block >= st.lo && r.block <= st.head && Number.isFinite(r.usd)));
}
const windowCounters = { scans: 0, full: 0, resumed: 0, calls: 0, unusable: 0 };
export function recentWindowStatus() { return { ...windowCounters }; }

export async function recentInbound(c, wallet, latest, { prior = null, chainKey = null } = {}) {
  // Per-chain chunk cap: default 9,000 (the Alchemy bound above); chains whose
  // RPCs enforce tighter getLogs ranges declare chunkBlocks (Sei: 1,900).
  const plan = recentWindowPlan(c, latest);
  const { chunk, lowest, windows } = plan;
  const deadline = Date.now() + 12_000;
  windowCounters.scans++;
  // One retry per failed chunk (budget permitting): the newest chunk holds
  // the most recent settles, and a single transient RPC failure there made
  // the card show "no inbound transfers" for a full snapshot TTL even
  // though the canary had just settled (observed 2026-07-08 on Polygon).
  const readChunk = async (from, to) => {
    const attemptChunk = () => rpcCall(c.rpcs, "eth_getLogs", [{
      address: c.token,
      topics: [TRANSFER_TOPIC, null, pad(wallet)],
      fromBlock: "0x" + from.toString(16),
      toBlock: "0x" + to.toString(16),
    }], 4000);
    windowCounters.calls++;
    let part;
    try {
      part = await attemptChunk();
    } catch (e1) {
      if (Date.now() + 4500 > deadline) throw e1; // no budget left for a retry
      if (isRateLimitError(e1)) throw e1; // a retry now only extends the limit
      windowCounters.calls++;
      part = await attemptChunk();
    }
    return Array.isArray(part) ? part.map((l) => rowFromLog(l, c)) : [];
  };
  const noteFailure = (e) => {
    // A rate-limited RPC answers the rest of this scan the same way: the
    // caller stops (the windows not read are counted).
    if (isRateLimitError(e)) {
      if (!loggedChunkFailure.has(c.label)) {
        loggedChunkFailure.add(c.label);
        console.warn(`[revenue] ${c.label} getLogs rate-limited; window scan stopped: ${pubErr(e, 160)}`);
      }
      return true;
    }
    // One line per rail per process: the scan's missed counter destroyed
    // the evidence of WHY chunks fail (2026-07-28: Sei read 28/28
    // unavailable through a relay that answered prod's egress in 39ms,
    // and nothing said what the actual per-chunk error was).
    if (!loggedChunkFailure.has(c.label)) {
      loggedChunkFailure.add(c.label);
      console.warn(`[revenue] ${c.label} getLogs chunk failed: ${pubErr(e, 160)}`);
    }
    return false;
  };

  let rows = null, coveredLo = latest + 1, missed = 0, attempted = 0;
  const priorOk = windowStateUsable(prior, c, wallet, latest);
  if (prior && !priorOk) windowCounters.unusable++;
  const overlap = Math.max(1, chainKey ? blocksForSeconds(chainKey, WINDOW_REORG_SECONDS) : Math.ceil(c.span / 100));
  const resumeFrom = priorOk ? Math.max(lowest, prior.head - overlap + 1) : null;
  if (priorOk && prior.head >= lowest - 1 && latest - resumeFrom + 1 <= chunk * plan.LOG_CHUNKS) {
    // The blocks after the stored head (and the overlap), newest first.
    try {
      const fresh = [];
      let freshLo = latest + 1;
      for (let to = latest; to >= resumeFrom; to -= chunk) {
        // Eight found before the stored head is reached: these blocks alone
        // are the answer, as in a full scan, and cost no more than one.
        if (fresh.length >= RECENT_ROWS) break;
        freshLo = Math.max(resumeFrom, to - chunk + 1);
        pushAll(fresh, await readChunk(freshLo, to));
      }
      if (freshLo > resumeFrom) { rows = fresh; coveredLo = freshLo; }
      else {
        rows = [...fresh, ...prior.rows.filter((r) => r.block < resumeFrom && r.block >= lowest).map((r) => ({ ...r }))];
        coveredLo = Math.max(lowest, Math.min(prior.lo, resumeFrom));
      }
      windowCounters.resumed++;
    } catch (e) {
      noteFailure(e);
      rows = null; // a full scan below, as before
    }
    // Fewer than eight known and the window reaches lower: read on down, as
    // a full scan would have.
    if (rows) {
      for (let to = coveredLo - 1; rows.length < RECENT_ROWS && to >= lowest && Date.now() < deadline; to -= chunk) {
        const from = Math.max(lowest, to - chunk + 1);
        try { pushAll(rows, await readChunk(from, to)); coveredLo = from; }
        catch (e) { missed++; noteFailure(e); break; }
      }
    }
  }
  if (!rows) {
    windowCounters.full++;
    rows = [];
    coveredLo = latest + 1;
    let contiguous = true;
    for (let i = 0; i < plan.LOG_CHUNKS && rows.length < RECENT_ROWS && Date.now() < deadline; i++) {
      const to = latest - i * chunk;
      // Nothing below the chain's floor can hold a transfer to this wallet.
      if (to <= 0 || to < plan.floor) break;
      attempted++;
      const from = Math.max(0, plan.floor, to - chunk + 1);
      try {
        pushAll(rows, await readChunk(from, to));
        if (contiguous) coveredLo = from;
      } catch (e) {
        missed++;
        contiguous = false;
        if (noteFailure(e)) break;
      }
    }
    // Windows never attempted (deadline exit or early stop with zero finds)
    // count as missed when the scan found NOTHING - a budget cutoff must not
    // read as a clean empty. Early stop after real finds stays a success.
    if (rows.length === 0 && attempted < windows) missed += windows - attempted;
  }
  rows.sort(byChainDesc);
  // Timestamps the kept state already holds are reused.
  const knownWhen = new Map((priorOk ? prior.rows : []).filter((r) => r.when).map((r) => [`${r.hash}:${r.logIndex}`, r.when]));
  const recent = rows.slice(0, RECENT_ROWS).map((r) => {
    const out = {
      usd: r.usd, from: r.from,
      tx: c.tx(r.hash),
      block: r.block,
      external: isExternalPayment({ payer: r.from, usd: r.usd }, { ourWallets: OUR_EVM_WALLETS, maxUsd: MAX_CALL_USD }),
      internal: r.from != null && OUR_EVM_WALLETS.has(r.from),
    };
    const when = knownWhen.get(`${r.hash}:${r.logIndex}`);
    if (when) out.when = when;
    return out;
  });
  // Best-effort block timestamps — one RPC call per transfer (8 max). Bounded by
  // a total deadline: rpcCall walks a fallback RPC list sequentially, so on a
  // throttled rail 8 transfers x N-RPC retries could run for minutes and hang the
  // whole /revenue response past the edge-proxy timeout (the outage this fixes).
  // Same deadline discipline as the getLogs loop above; timestamps are optional.
  const tsDeadline = Date.now() + 8_000;
  for (const t of recent) {
    if (t.when) continue;
    if (Date.now() > tsDeadline) break;
    try {
      const blk = await rpcCall(c.rpcs, "eth_getBlockByNumber", ["0x" + t.block.toString(16), false], 3000);
      if (blk?.timestamp) t.when = new Date(parseInt(blk.timestamp, 16) * 1000).toISOString();
    } catch { /* timestamp is nice-to-have, not required */ }
  }
  // What the next scan resumes from: every transfer in [lo, head], the
  // newest WINDOW_STATE_ROWS of them (lo raised past a block it cut into).
  let state = null;
  if (coveredLo <= latest) {
    let kept = rows.filter((r) => r.block >= coveredLo);
    let lo = coveredLo;
    if (kept.length > WINDOW_STATE_ROWS) {
      const cut = kept[WINDOW_STATE_ROWS].block;
      kept = kept.filter((r) => r.block > cut);
      lo = cut + 1;
    }
    const whenOf = new Map(recent.filter((t) => t.when).map((t, i) => [i, t.when]));
    const top = rows.slice(0, RECENT_ROWS);
    kept = kept.map((r) => { const i = top.indexOf(r); return i >= 0 && whenOf.has(i) ? { ...r, when: whenOf.get(i) } : r; });
    state = { v: WINDOW_STATE_VERSION, wallet: String(wallet).toLowerCase(), token: String(c.token).toLowerCase(), head: latest, lo, rows: kept };
  }
  return { recent, missed, chunks: windows, state };
}

const loggedChunkFailure = new Set();

// The window scans' state across restarts: one document (the state database,
// or the file REVENUE_WINDOW_SCAN_FILE without one) holding each rail's
// state from recentInbound, read once per process before the first scan that
// needs it and written after each refresh that changed it. A store that
// cannot be read, or a body this build does not read, is no state: every
// rail reads its whole window, as before (logged once).
const WINDOW_SCAN_FILE = process.env.REVENUE_WINDOW_SCAN_FILE || join(dataRoot(), "revenue-window-scan.json");
const windowScanDoc = createJsonDocument({ name: "revenue-window-scan", file: WINDOW_SCAN_FILE, log: () => {}, importFromFile: false, writeThroughFiles: false });
let windowScans = null;
let windowScansLoad = null;
let windowScansDirty = false;
const windowScanLogged = new Set();
function windowScanNote(key, line) { if (!windowScanLogged.has(key)) { windowScanLogged.add(key); console.warn(line); } }
const WINDOW_SCAN_LOAD_MS = 3_000;
async function loadWindowScans() {
  if (windowScans) return windowScans;
  windowScansLoad ||= (async () => {
    let body = null, timer;
    try {
      body = await Promise.race([windowScanDoc.load(null), new Promise((r) => { timer = setTimeout(() => r(undefined), WINDOW_SCAN_LOAD_MS); timer.unref?.(); })]);
    } catch { body = undefined; } finally { clearTimeout(timer); }
    const m = new Map();
    if (body === undefined) windowScanNote("load", "[revenue] window scan state not read in time; this refresh reads each rail's whole window");
    else if (body != null) {
      if (body && typeof body === "object" && body.v === WINDOW_STATE_VERSION && body.chains && typeof body.chains === "object" && !Array.isArray(body.chains)) {
        for (const [k, st] of Object.entries(body.chains)) m.set(k, st);
      } else windowScanNote("body", "[revenue] window scan state unreadable; this refresh reads each rail's whole window");
    }
    windowScans = m;
    return m;
  })();
  return windowScansLoad;
}
function saveWindowScans() {
  if (!windowScans || !windowScansDirty) return;
  windowScansDirty = false;
  try { void Promise.resolve(windowScanDoc.save({ v: WINDOW_STATE_VERSION, chains: Object.fromEntries(windowScans) })).catch(() => {}); } catch { /* the next refresh writes again */ }
}
/** Tests: forget the in-memory window state (the next scan reads the store). */
export function _forgetWindowScansForTest() { windowScans = null; windowScansLoad = null; windowScansDirty = false; windowScanLogged.clear(); }

async function evmRail(name, wallet) {
  const c = EVM[name];
  const out = { rail: c.label, asset: c.asset, wallet: wallet || null, explorer: wallet ? c.explorer(wallet) : null, balance: null, recent: [], error: null, scanNote: null };
  if (!wallet) { out.error = "the receiving wallet is not configured on this server"; return out; }
  try {
    // Cheap head-state calls (balance, block number) go publics-first: any free
    // RPC serves them, so Alchemy compute units are reserved for the chunked
    // historical eth_getLogs below, where publics genuinely fail (c.rpcs keeps
    // Alchemy first there). rpcCall walks the list on error, so a flaky public
    // still falls through to Alchemy — and this all runs in the background
    // refresh, never on a visitor's request path.
    const urlOf = (u) => (typeof u === "string" ? u : u.url);
    const cheapRpcs = [...c.rpcs.filter((u) => !urlOf(u).includes("alchemy")), ...c.rpcs.filter((u) => urlOf(u).includes("alchemy"))];
    const balHex = await rpcCall(cheapRpcs, "eth_call", [{ to: c.token, data: "0x70a08231" + pad(wallet).slice(2) }, "latest"]);
    out.balance = unitsToUsd(BigInt(balHex && balHex !== "0x" ? balHex : "0x0").toString(), c.decimals ?? 6);
    const latest = parseInt(await rpcCall(cheapRpcs, "eth_blockNumber", []), 16);
    // A chain whose block time changes (Base Denim) is re-measured (throttled,
    // never throws) so c.span below counts the same hours at the live rate.
    if (blockTimeChanges(name)) await refreshBlockMs(name, rpcHeaderReader((m, p) => rpcCall(cheapRpcs, m, p)));

    // Prefer the ledger. These transfers are already indexed by the background
    // revenue sync; re-deriving them here meant chunked eth_getLogs on every
    // snapshot refresh - 221 Alchemy calls per refresh, measured by a
    // production egress census, up to 144 times a day under crawler traffic.
    //
    // Falls back to the live scan when the ledger has nothing for this chain,
    // which is the honest reading of an empty result: a cold boot or an
    // unsynced chain must not render as "no settlements". The fallback is the
    // exact code that ran before, so the worst case is the old behaviour.
    // Imported LAZILY, inside the async call, not at module scope.
    // revenue-ledger.js already imports this file, so a static import here
    // closes a cycle and the server dies at boot with "Cannot access
    // ALGORAND_INDEXER_BASES before initialization" - verified, not guessed.
    // By the time a rail is scanned both modules are fully evaluated, so a
    // dynamic import resolves cleanly. Same class of cycle that took the
    // marketplace down earlier today, same fix shape.
    let ledgerRows = [];
    try {
      const { ledgerRecent } = await import("./revenue-ledger.js");
      ledgerRows = ledgerRecent(c.ledgerChain || name, wallet, { limit: 8 });
    } catch { /* ledger unavailable -> live scan below */ }
    let recent = ledgerRows.map((t) => ({ ...t, tx: t.txHash ? c.tx(t.txHash) : null }));
    let missed = 0, chunks = 0, viaLedger = recent.length > 0;
    if (!viaLedger) {
      const states = await loadWindowScans();
      const prior = states.get(name) || null;
      const r = await recentInbound(c, wallet, latest, { prior, chainKey: name });
      ({ recent, missed, chunks } = r);
      if (prior && !windowStateUsable(prior, c, wallet, latest)) windowScanNote(`chain:${name}`, `[revenue] ${c.label} stored window state does not fit this scan; read the whole window`);
      if (r.state) { states.set(name, r.state); windowScansDirty = true; }
    }
    out.recent = recent;
    out.recentSource = viaLedger ? "ledger" : "chain-scan";
    out.externalUsd = Number(recent.filter((t) => t.external).reduce((s, t) => s + t.usd, 0).toFixed(6));
    out.windowBlocks = c.span;
    if (missed) out.scanNote = `transfer scan partial: ${missed}/${chunks} windows unavailable from public RPCs (the rail is live)`;
  } catch (e) {
    out.error = pubErr(e, 120);
  }
  return out;
}

/**
 * The snapshot's recent-transfer rows, re-read from the ledger at request time.
 * The snapshot is cached for an hour and refreshed in the background (the
 * balances cost chain calls), so rows read inside it could be an hour old and
 * the first page load after a refresh started still showed them. Only rails
 * whose rows came from the ledger are re-read; that read is one indexed
 * SQLite query per rail. Returns a new snapshot object, never mutating the
 * cached one. `ledgerRecentFn` is revenue-ledger's ledgerRecent (passed in:
 * a static import would close the module cycle described in evmRail).
 */
/** The newest transfer in `recent` that one of OUR wallets paid. */
export function newestOwnSettle(recent) {
  return (Array.isArray(recent) ? recent : []).find((t) => t && t.when && t.internal === true) || null;
}

/**
 * The /api/revenue body. The per-transfer `recent` rows stay server-side: each
 * names the paying wallet (`from`), and even without that field its tx hash
 * resolves to the payer on chain, so publishing them would publish who pays
 * us. Wallet balances stay server-side too: the balance fields and the
 * combined `totalUsd` are operator-only (operatorRevenueBody). What leaves is
 * per rail: our own wallet address, a reachability word, the counts and
 * totals, and `lastInbound`, which is only ever one of OUR settles (see
 * newestOwnSettle). Pure: never mutates the cached snapshot.
 */
/** A snapshot rail label's chain key ("Optimism" -> "optimism"). The label is
 *  the scan's join key (stored snapshots, the market pages), so it stays as
 *  it is; pages and answers show railDisplayName instead. */
export function railKeyOfLabel(label) {
  const hit = Object.entries(EVM).find(([, c]) => c.label === label) || Object.entries(GATED_EVM).find(([, c]) => c.label === label);
  if (hit) return hit[0];
  return { Solana: "solana", Stellar: "stellar", Algorand: "algorand" }[label] || null;
}
/** The official chain name for a snapshot rail label (src/rails.js), else the label. */
export function railDisplayName(label) {
  const key = railKeyOfLabel(label);
  return key ? chainDisplayName(key) : label;
}

/** The EVM read-configs whose chains are still scanned: a retired rail
 *  (src/rails.js RETIRED_RAILS) takes no new payment, so its read-config is
 *  kept only to name and count its past sales (the ledger's history and
 *  totals read every key of EVM; nothing scans a retired chain again). */
export function scannedEvmKeys(env = process.env) {
  const live = Object.keys(EVM).filter((k) => !isRetiredNetwork(k));
  // The hosted service's wallet receives on every chain in the table, so it
  // reads them all. A server run by someone else reads only the networks it
  // is configured to accept (NETWORK and PAYMENT_NETWORKS): a testnet boot
  // has no reason to query the mainnet RPC of a chain it does not sell on,
  // and those reads only logged errors.
  if (isHostedService(env.BASE_URL, env)) return live;
  const mine = new Set([String(env.NETWORK || "base"), ...String(env.PAYMENT_NETWORKS || "").split(",")].map((n) => n.trim().toLowerCase()).filter(Boolean));
  return live.filter((k) => mine.has(k.toLowerCase()));
}

/** A public per-chain map ({ chain: figures }) with the retired rails folded
 *  into one RETIRED_NETWORKS_KEY row while RETIRED_RAILS_PRESENTATION is
 *  "folded": counts and dollars summed, so every total is unchanged. */
export function foldRetiredPerChain(per, presentation = RETIRED_RAILS_PRESENTATION) {
  if (!per || typeof per !== "object" || presentation !== "folded") return per;
  let folded = null;
  const out = {};
  for (const [k, v] of Object.entries(per)) {
    if (!isRetiredNetwork(k)) { out[k] = v; continue; }
    folded ||= { externalUsd: 0, externalCount: 0, inboundUsd: 0, inboundCount: 0, caughtUp: true, syncedAt: null, oldestSyncedAt: null, retired: true, name: RETIRED_NETWORKS_LABEL };
    folded.externalUsd += Number(v?.externalUsd) || 0;
    folded.externalCount += Number(v?.externalCount) || 0;
    folded.inboundUsd += Number(v?.inboundUsd) || 0;
    folded.inboundCount += Number(v?.inboundCount) || 0;
  }
  if (folded) {
    folded.externalUsd = Number(folded.externalUsd.toFixed(6));
    folded.inboundUsd = Number(folded.inboundUsd.toFixed(6));
    out[RETIRED_NETWORKS_KEY] = folded;
  }
  return out;
}

/** The public daily series ({ days: [{ day, chain, ...figures }] }) with the
 *  retired rails' rows folded into one RETIRED_NETWORKS_KEY row per day while
 *  folded: every numeric field summed, so each day's total is unchanged. */
export function foldRetiredDays(daily, presentation = RETIRED_RAILS_PRESENTATION) {
  if (presentation !== "folded" || !daily || !Array.isArray(daily.days)) return daily;
  const out = [];
  const byDay = new Map();
  for (const row of daily.days) {
    if (!row || !isRetiredNetwork(row.chain)) { out.push(row); continue; }
    let f = byDay.get(row.day);
    if (!f) { f = { day: row.day, chain: RETIRED_NETWORKS_KEY }; byDay.set(row.day, f); out.push(f); }
    for (const [k, v] of Object.entries(row)) if (k !== "day" && k !== "chain" && typeof v === "number") f[k] = (f[k] || 0) + v;
  }
  for (const f of byDay.values()) for (const [k, v] of Object.entries(f)) if (typeof v === "number") f[k] = /Usd$/.test(k) ? Number(v.toFixed(6)) : v;
  out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : String(a.chain).localeCompare(String(b.chain))));
  return { ...daily, days: out };
}

export function publicRevenueSnapshot(snap) {
  if (!snap || !Array.isArray(snap.rails)) return snap;
  const withFold = (o) => (o.allTime?.perChain ? { ...o, allTime: { ...o.allTime, perChain: foldRetiredPerChain(o.allTime.perChain) } } : o);
  snap = withFold({ ...snap, rails: snap.rails.filter((r) => !(r && isRetiredNetwork(railKeyOfLabel(r.rail) || r.rail))) });
  const rails = snap.rails.map((r) => {
    if (!r || typeof r !== "object") return r;
    const { recent, balance, staleBalance, balanceAsOf, ...rest } = r;
    const li = rest.lastInbound;
    if (li && li.internal !== true) delete rest.lastInbound;
    return { ...rest, name: railDisplayName(rest.rail), status: railStatus(r), ...(balanceAsOf ? { readAsOf: balanceAsOf } : {}) };
  });
  const { totalUsd, ...pub } = snap;
  return {
    ...pub,
    rails,
    note: "Rails read from public RPCs (best-effort per rail). Wallet balances are not published; each wallet address is public and its holdings can be read on chain. windowExternalUsd counts only classified external per-call payments in the recent scan windows. Per-payment rows are not published: a transaction hash resolves to its payer on chain. lastInbound is our own newest settle on each rail (canary or volume run), never an outside buyer's. name is the chain's official name; rail is its fixed label.",
  };
}

/**
 * A rail's reachability as one word: "live" (read this refresh), "cached"
 * (carried forward from the last good read) or "unreachable" (never read).
 * The /revenue table and the public JSON both say it this way, so neither
 * needs the balance it is derived from.
 */
export function railStatus(r) {
  if (!r || r.balance == null) return "unreachable";
  return r.staleBalance ? "cached" : "live";
}

/** The HTTP max-age /api/revenue sends; `cacheSeconds` in its body is this. */
export const REVENUE_API_MAX_AGE_S = 30;
/**
 * The cadence fields: `cacheSeconds` is how long the HTTP answer may be
 * reused (the max-age sent), `refreshesEverySeconds` how often the rail scan
 * behind it runs, and `nextRefreshAt` when this snapshot's scan is due (now
 * when it is already due: a read past it starts the scan in the background).
 */
export function revenueCadenceFields(snap, now = snapDeps.now()) {
  const at = Date.parse(snap?.asOf || "");
  const freshness = revenueSnapshotFreshness(snap, now);
  // A snapshot missing a rail read now is due at once, whatever its age.
  const due = !Number.isFinite(at) ? null : freshness === "fresh" ? Math.max(at + REVENUE_SNAPSHOT_TTL_MS, now) : now;
  // A snapshot past its period and grace is marked in fields, with its age:
  // the refresh behind it is not landing, so a reader does not take it as current.
  const staleMark = freshness === "stale" ? { stale: true, ageSeconds: Math.max(0, Math.round((now - at) / 1000)) } : {};
  return { cacheSeconds: REVENUE_API_MAX_AGE_S, refreshesEverySeconds: Math.round(REVENUE_SNAPSHOT_TTL_MS / 1000), nextRefreshAt: due == null ? null : new Date(due).toISOString(), freshness, ...staleMark };
}

/** The operator view: the full snapshot, balances and totalUsd included. */
export function operatorRevenueBody(snap, ledger = {}) {
  return { ...snap, ...revenueCadenceFields(snap), ...ledger, operatorView: true };
}

/** Fields no public revenue body carries: the per-source breakdown is an
 *  operator view (/__operator/revenue-by-source.json), never public. */
const OPERATOR_ONLY_REVENUE_FIELDS = Object.freeze(["bySource"]);
const withoutOperatorFields = (o) => {
  if (!o || typeof o !== "object") return o;
  const out = { ...o };
  for (const k of OPERATOR_ONLY_REVENUE_FIELDS) delete out[k];
  // The AWS Marketplace share is public in dollars only: its sale count is an
  // operator figure (/__operator/revenue.json). The headline count includes it.
  const aws = out.allTime?.awsMarketplace;
  if (aws && typeof aws === "object") {
    const { externalCount: _count, ...awsPublic } = aws;
    out.allTime = { ...out.allTime, awsMarketplace: awsPublic };
  }
  return out;
};

/** The public view: publicRevenueSnapshot plus the ledger totals. */
export function publicRevenueBody(snap, ledger = {}) {
  return withoutOperatorFields({ ...publicRevenueSnapshot(snap), ...revenueCadenceFields(snap), ...ledger });
}

/**
 * The revenue JSON handlers. `snapshot()` resolves the rails snapshot,
 * `ledger()` the ledger totals, `bySource()` the per-source breakdown (served
 * only by the operator's bySourceHandler), `authed(req)` the operator check. The public
 * one never carries a balance; the operator one answers anyone else with
 * `refuse(req, res)`, the 404 every other /__operator surface answers.
 */
export function revenueApiHandlers({ snapshot, ledger, bySource = null, authed, refuse = (_req, res) => res.status(404).json({ ok: false, error: "not-found" }) }) {
  const fail = (res, e) => res.status(500).json({ error: "revenue snapshot failed", detail: pubErr(e, 120) });
  return {
    publicHandler: async (_req, res) => {
      try {
        const body = publicRevenueBody(await snapshot(), await ledger());
        res.set("Cache-Control", `public, max-age=${REVENUE_API_MAX_AGE_S}`).json(body);
      } catch (e) { fail(res, e); }
    },
    operatorHandler: async (req, res) => {
      if (!authed(req)) return refuse(req, res);
      res.set("Cache-Control", "no-store");
      try {
        res.json(operatorRevenueBody(await snapshot(), await ledger()));
      } catch (e) { fail(res, e); }
    },
    // Revenue by payment source (src/revenue-sources.js): operator only.
    bySourceHandler: async (req, res) => {
      if (!authed(req)) return refuse(req, res);
      res.set("Cache-Control", "private, no-store");
      if (typeof bySource !== "function") return res.status(404).json({ ok: false, error: "not-found" });
      try {
        res.json({ operatorView: true, bySource: await bySource() });
      } catch (e) { res.status(500).json({ error: "revenue by source failed", detail: pubErr(e, 120) }); }
    },
  };
}

export function withFreshRecent(snap, ledgerRecentFn, ledgerNewestOwnFn = null) {
  if (!snap || !Array.isArray(snap.rails) || typeof ledgerRecentFn !== "function") return snap;
  const byLabel = new Map(Object.entries(EVM).map(([name, c]) => [c.label, [name, c]]));
  let changed = false;
  const rails = snap.rails.map((rail) => {
    if (!rail || !rail.wallet) return rail;
    const hit = byLabel.get(rail.rail);
    if (!hit) return rail;
    const [name, c] = hit;
    let out = rail;
    // Recent rows: re-read only where the snapshot's rows came from the
    // ledger (a chain-scan fallback is kept as scanned).
    if (rail.recentSource === "ledger") {
      let rows = [];
      try { rows = ledgerRecentFn(c.ledgerChain || name, rail.wallet, { limit: 8 }); } catch { rows = []; }
      if (Array.isArray(rows) && rows.length) {
        const recent = rows.map((t) => ({ ...t, tx: t.txHash ? c.tx(t.txHash) : null }));
        out = { ...rail, recent, externalUsd: Number(recent.filter((t) => t.external).reduce((sum, t) => sum + t.usd, 0).toFixed(6)) };
      }
    }
    // The proof row is our own newest settle. On a busy rail the capped page
    // above holds only outside buyers, so read our newest settle directly.
    // Read for every EVM rail with a wallet, whatever the recent rows' source:
    // a snapshot built before the ledger had rows (chain-scan) or a ledger
    // page that came back empty must not leave the chain page without it.
    if (typeof ledgerNewestOwnFn === "function") {
      const seen = newestOwnSettle(out.recent);
      let own = seen ? { when: seen.when, tx: seen.tx || null, usd: Number.isFinite(seen.usd) ? seen.usd : null } : null;
      if (!own) { try { const r = ledgerNewestOwnFn(c.ledgerChain || name, rail.wallet); if (r && r.when) own = { when: r.when, tx: r.txHash ? c.tx(r.txHash) : null, usd: Number.isFinite(r.usd) ? r.usd : null }; } catch { /* keep the snapshot's row */ } }
      const prevWhen = rail.lastInbound?.internal === true ? Date.parse(rail.lastInbound.when) : -Infinity;
      if (own && Date.parse(own.when) >= prevWhen) out = { ...out, lastInbound: { ...own, internal: true } };
    }
    if (out !== rail) changed = true;
    return out;
  });
  return changed ? { ...snap, rails } : snap;
}

// The EVM rails bound "recent" by a block window; Solana (last 6 signatures)
// and Stellar (Horizon's last 10 payment ops) are bounded by COUNT — entries
// can be arbitrarily old. The per-rail externalUsd (and therefore the site
// total) must not count stale history as in-window revenue: sum only entries
// younger than this. Display still lists the older entries with honest tags.
const RECENT_WINDOW_MS = 24 * 3600 * 1000;
const inWindow = (t) => t.when != null && Date.now() - Date.parse(t.when) <= RECENT_WINDOW_MS;

async function solanaRail(wallet) {
  const out = { rail: "Solana", asset: "USDC", wallet: wallet || null, explorer: wallet ? `https://solscan.io/account/${wallet}` : null, balance: null, recent: [], error: null };
  if (!wallet) { out.error = "the Solana receiving wallet is not configured on this server"; return out; }
  try {
    const res = await tokenAccountsByOwner((m, p) => rpcCall(SOLANA_RPCS, m, p, 6000), wallet, { mint: USDC_SOL_MINT });
    out.balance = (res?.value || []).reduce((s, a) => s + (a?.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0), 0);
    // Query the TOKEN ACCOUNT for signatures (not the wallet) — USDC transfers
    // hit the associated token account, not the owner address.
    const tokenAccount = res?.value?.[0]?.pubkey || wallet;
    const sigs = await rpcCall(SOLANA_RPCS, "getSignaturesForAddress", [tokenAccount, { limit: 6 }], 6000);
    // Decode each recent tx's USDC delta + payer (same helpers as the daily
    // scanner) so internal test money classifies here too. Best-effort under
    // a budget: an undecodable tx stays a bare signature link. Keyed lane
    // first: a cold /revenue waits on this card under its own deadline, and
    // at six reads per snapshot the card carries none of the lane load.
    const deadline = Date.now() + 12_000;
    out.recent = [];
    for (const s of Array.isArray(sigs) ? sigs : []) {
      const item = {
        tx: `https://solscan.io/tx/${s.signature}`,
        when: s.blockTime ? new Date(s.blockTime * 1000).toISOString() : null,
        err: s.err ? true : false,
      };
      if (!s.err && Date.now() < deadline) {
        try {
          const txn = await solanaHistoryRead("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }], { timeoutMs: 5000, keyedFirst: true, caller: "revenue-card" });
          const usd = Number(usdcDeltaForOwner(txn?.meta, wallet).toFixed(6));
          if (usd > 0) {
            item.usd = usd;
            item.from = payerFromMeta(txn?.meta, wallet);
            item.external = isExternalPayment({ payer: item.from, usd }, { ourWallets: OUR_SOLANA_WALLETS, maxUsd: MAX_CALL_USD });
            item.internal = item.from != null && OUR_SOLANA_WALLETS.has(item.from);
          }
        } catch { /* leave as a bare signature link */ }
      }
      out.recent.push(item);
    }
    out.externalUsd = Number(out.recent.filter((t) => t.external && inWindow(t)).reduce((s, t) => s + t.usd, 0).toFixed(6));
  } catch (e) {
    out.error = pubErr(e, 120);
  }
  return out;
}

// Stellar — read USDC balance + recent payments via Horizon API.
export const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

// Parse one Horizon payment-ish record into { tx, when, usd, from } — or null
// when it isn't an inbound canonical-issuer USDC transfer to `wallet`.
// x402 settlements are invoke_host_function (Soroban); wallet funding can be
// path_payment_strict_send or payment. Issuer check, not just code: anyone can
// issue an asset named "USDC" and pay the wallet to fake revenue on the card.
export function parseStellarPayment(r, wallet) {
  if (r.type === "payment" || r.type === "path_payment_strict_send" || r.type === "path_payment_strict_receive") {
    if (r.to !== wallet) return null;
    if (r.asset_code !== "USDC" || r.asset_issuer !== USDC_ISSUER) return null;
    return {
      tx: `https://stellar.expert/explorer/public/tx/${r.transaction_hash}`,
      when: r.created_at || null,
      usd: Number(r.amount) || 0,
      from: r.from || null,
    };
  }
  if (r.type === "invoke_host_function") {
    // Soroban x402 settlement — the operation itself carries no amount/asset,
    // but Horizon attaches asset_balance_changes with the real SEP-41
    // transfer. NOTE: r.source_account is the facilitator's fee-sponsoring
    // channel account, NOT the payer — the balance change's `from` is the
    // actual buying wallet.
    const changes = (r.asset_balance_changes || []).filter(
      (c) => c.type === "transfer" && c.to === wallet && c.asset_code === "USDC" && c.asset_issuer === USDC_ISSUER
    );
    if (!changes.length) return null; // touched the wallet but paid it nothing
    return {
      tx: `https://stellar.expert/explorer/public/tx/${r.transaction_hash}`,
      when: r.created_at || null,
      usd: Number(changes.reduce((s, c) => s + Number(c.amount || 0), 0).toFixed(7)),
      from: changes[0].from || null,
    };
  }
  return null;
}

// Fold parsed payment entries into per-UTC-day buckets over a trailing window.
// Pure — `now` is injectable so tests are deterministic. Buyers are unique
// `from` wallets (per day in each bucket, across the window in totals).
export function bucketStellarActivity(entries, { days = 30, now = Date.now() } = {}) {
  const DAY = 86_400_000;
  const buckets = [];
  const byDate = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(now - i * DAY).toISOString().slice(0, 10);
    const b = { date, tx: 0, usd: 0, buyers: new Set() };
    buckets.push(b);
    byDate.set(date, b);
  }
  const allBuyers = new Set();
  const totals = { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 };
  for (const e of entries) {
    const t = Date.parse(e?.when || "");
    if (!Number.isFinite(t)) continue;
    const b = byDate.get(new Date(t).toISOString().slice(0, 10));
    if (!b) continue; // outside the window
    b.tx += 1;
    b.usd += e.usd || 0;
    if (e.from) { b.buyers.add(e.from); allBuyers.add(e.from); }
    totals.tx += 1;
    totals.usd += e.usd || 0;
    if (e.internal) { totals.internalTx += 1; totals.internalUsd += e.usd || 0; }
  }
  totals.usd = Number(totals.usd.toFixed(6));
  totals.internalUsd = Number(totals.internalUsd.toFixed(6));
  totals.buyers = allBuyers.size;
  return {
    days,
    buckets: buckets.map((b) => ({ date: b.date, tx: b.tx, usd: Number(b.usd.toFixed(6)), buyers: b.buyers.size })),
    totals,
  };
}

// ---------------------------------------------------------------------------
// Scan bounds for the trailing-window activity walkers below.
//
// A paged scan stops for exactly one of three reasons: it reached the far edge
// of the window (complete), the source ran out of pages (complete), or it hit
// a bound we imposed (truncated, and the totals are an honest floor).
//
// That bound used to be a PAGE COUNT, ten everywhere. A page count is a poor
// proxy for cost: it drifts with the page size each source happens to return
// and with how fast the source answers, and it silently turns into a hard
// ceiling on the reported number. Measured on Base 2026-09-20, the busiest
// seller's payTo held 30,253 inbound USDC transfers in the trailing 30 days
// and every surface we rendered said exactly 10,000 - ten pages of a thousand
// - for months, because the walk stopped mid-window every single time. The
// walk was already keyset (each source's own cursor), so nothing was wrong
// with the paging; the bound was simply placed where a real figure used to be.
//
// Bound the WALL CLOCK instead, which is what a page load can actually afford
// and what the cost of a scan is proportional to. The page ceiling stays only
// as a backstop against a cursor that never terminates. Same Base wallet:
// 31 pages, 7.0s end to end, median 222ms per page, so the default budget
// carries roughly 1.7x the busiest wallet on the chain and degrades honestly
// (truncated: true) rather than lying when a source has a slow day.
const SCAN_BUDGET_MS = Math.max(1000, Number(process.env.MARKET_SCAN_BUDGET_MS) || 12_000);
// Backstop only. At the measured page sizes this is 40k-200k records, far past
// any wallet we have seen, so in practice the clock is always what stops a
// long walk and this only catches a source that keeps handing back cursors.
const SCAN_MAX_PAGES = 200;
/** Deadline for one scan. Call sites compare against it before each fetch. */
const scanDeadline = (budgetMs = SCAN_BUDGET_MS) => Date.now() + budgetMs;

// Trailing-window activity scan: page Horizon's payments feed back `days`
// days (newest first, 200 records a page, bounded by the scan budget above —
// a wallet busier than the budget carries sets `truncated: true` and the
// totals are an honest floor, never an estimate).
export async function stellarActivity(wallet, { days = 30, maxPages = SCAN_MAX_PAGES, budgetMs = SCAN_BUDGET_MS } = {}) {
  const out = { rail: "Stellar", wallet: wallet || null, days, buckets: [], totals: { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 }, truncated: false, error: null };
  if (!wallet) { out.error = "the Stellar receiving wallet is not configured on this server"; return out; }
  const ours = new Set([...OUR_STELLAR_WALLETS, wallet]);
  const cutoff = Date.now() - days * 86_400_000;
  const entries = [];
  try {
    let url = `https://horizon.stellar.org/accounts/${wallet}/payments?order=desc&limit=200`;
    const until = scanDeadline(budgetMs);
    let more = false; // a cursor is still pending, i.e. we stopped early
    for (let page = 0; page < maxPages && url; page++) {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) { out.error = `Horizon HTTP ${res.status}`; return out; }
      const data = await readJsonCapped(res, RPC_SCAN_MAX_BYTES, { background: true });
      const records = data?._embedded?.records || [];
      // Cleared every iteration so that ANY exit path is honest: `more` means
      // "we stopped with a cursor still pending", and only the line that sets it
      // just before the deadline check can claim that. Carrying the flag across
      // iterations marked a walk that ran cleanly to the window edge as truncated.
      more = false;
      if (!records.length) { url = null; break; }
      let pastWindow = false;
      for (const r of records) {
        const t = Date.parse(r?.created_at || "");
        if (Number.isFinite(t) && t < cutoff) { pastWindow = true; break; }
        const entry = parseStellarPayment(r, wallet);
        if (!entry) continue;
        entry.internal = entry.from != null && ours.has(entry.from);
        entries.push(entry);
      }
      if (pastWindow) { url = null; break; }
      // Only follow Horizon's own cursor links — never an arbitrary URL from
      // a response body.
      const next = data?._links?.next?.href || "";
      url = next.startsWith("https://horizon.stellar.org/") ? next : null;
      if (!url) break;
      more = true;
      if (Date.now() >= until) break;
    }
    out.truncated = more;
  } catch (e) {
    out.error = pubErr(e, 120);
    return out;
  }
  const bucketed = bucketStellarActivity(entries, { days });
  out.buckets = bucketed.buckets;
  out.totals = bucketed.totals;
  return out;
}
export async function stellarRail(wallet) {
  const out = { rail: "Stellar", asset: "USDC", wallet: wallet || null, explorer: wallet ? `https://stellar.expert/explorer/public/account/${wallet}` : null, balance: null, recent: [], error: null };
  if (!wallet) { out.error = "the Stellar receiving wallet is not configured on this server"; return out; }
  try {
    // Balance - walk Horizon providers (primary + fallback) on timeout/error.
    const bal = await getJsonAcross(STELLAR_HORIZON_URLS, `/accounts/${wallet}`);
    if (!bal.ok) { out.error = bal.error || `Horizon HTTP ${bal.status}`; return out; }
    const acct = bal.json;
    const usdcBalance = acct.balances?.find((b) => b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER);
    out.balance = usdcBalance ? Number(usdcBalance.balance) : 0;
    // Recent payments (incoming USDC) - prefer the provider the balance read
    // succeeded on, then the rest of the list.
    try {
      const pay = await getJsonAcross([bal.base, ...STELLAR_HORIZON_URLS], `/accounts/${wallet}/payments?order=desc&limit=10`);
      if (pay.ok) {
        const records = pay.json?._embedded?.records || [];
        // Internal = the committed canary burner set + this wallet itself
        // (self-transfers/funding moves are never external revenue).
        const ours = new Set([...OUR_STELLAR_WALLETS, wallet]);
        for (const r of records) {
          const entry = parseStellarPayment(r, wallet);
          if (!entry) continue;
          entry.external = isExternalPayment({ payer: entry.from, usd: entry.usd }, { ourWallets: ours, maxUsd: MAX_CALL_USD });
          entry.internal = entry.from != null && ours.has(entry.from);
          out.recent.push(entry);
        }
      }
      // Same aggregation the EVM and Solana rails do: sum the per-call-sized
      // external inbound so the card's "external in window" line and the
      // site-wide windowExternalUsd total include Stellar.
      out.externalUsd = Number(out.recent.filter((t) => t.external && inWindow(t)).reduce((s, t) => s + (t.usd || 0), 0).toFixed(6));
    } catch { /* payment scan is best-effort */ }
  } catch (e) {
    out.error = pubErr(e, 120);
  }
  return out;
}

// Algorand — read USDC balance + recent inbound ASA transfers via AlgoNode's
// free algod (balance) and indexer (transaction history) endpoints, both
// keyless. USDC is ASA 31566704 (6 decimals); explorer links go to allo.info.
export async function algorandRail(wallet) {
  const out = { rail: "Algorand", asset: "USDC", wallet: wallet || null, explorer: wallet ? `https://allo.info/account/${wallet}` : null, balance: null, recent: [], error: null };
  if (!wallet) { out.error = "the Algorand receiving wallet is not configured on this server"; return out; }
  try {
    // Balance - walk algod providers (relay first when configured, then the
    // direct Nodely bases) on timeout/error.
    const bal = await getJsonAcross(ALGORAND_ALGOD_BASES, `/v2/accounts/${wallet}`, { okStatuses: [404] });
    if (bal.status === 404) {
      // A fresh wallet that has never opted in to ASA 31566704 is a valid
      // state, not an error — it just holds no USDC (and can't be paid until
      // it opts in).
      out.balance = 0;
    } else if (!bal.ok) {
      out.error = bal.error || `algod HTTP ${bal.status}`;
      return out;
    } else {
      const acct = bal.json;
      const usdcAsset = (acct.assets || []).find((a) => a["asset-id"] === 31566704);
      out.balance = usdcAsset ? Number(usdcAsset.amount) / 1e6 : 0;
    }
    // Recent inbound USDC transfers (indexer) - walk indexer providers too.
    try {
      const tx = await getJsonAcross(ALGORAND_INDEXER_BASES, `/v2/accounts/${wallet}/transactions?asset-id=31566704&tx-type=axfer&limit=10`);
      if (tx.ok) {
        const txData = tx.json;
        // Internal = the committed canary burner set + this wallet itself
        // (self-transfers/funding moves are never external revenue).
        const ours = new Set([...OUR_ALGORAND_WALLETS, wallet]);
        for (const t of txData?.transactions || []) {
          const xfer = t["asset-transfer-transaction"];
          // Defense in depth, matching stellarRail's issuer check: re-verify
          // the ASA id per record even though the URL already filters
          // asset-id=31566704 — a filter regression/typo must not let a
          // fake-ASA airdrop count as revenue.
          if (!xfer || xfer["asset-id"] !== 31566704 || xfer.receiver !== wallet) continue; // inbound only, real USDC only
          const usd = Number(xfer.amount) / 1e6;
          const entry = {
            tx: `https://allo.info/tx/${t.id}`,
            when: t["round-time"] ? new Date(t["round-time"] * 1000).toISOString() : null,
            usd,
            from: t.sender || null,
          };
          entry.external = isExternalPayment({ payer: entry.from, usd }, { ourWallets: ours, maxUsd: MAX_CALL_USD });
          entry.internal = entry.from != null && ours.has(entry.from);
          out.recent.push(entry);
        }
      }
      // Same aggregation the other rails do: sum the per-call-sized external
      // inbound so the card's "external in window" line and the site-wide
      // windowExternalUsd total include Algorand.
      out.externalUsd = Number(out.recent.filter((t) => t.external && inWindow(t)).reduce((s, t) => s + (t.usd || 0), 0).toFixed(6));
    } catch { /* transaction scan is best-effort */ }
  } catch (e) {
    out.error = pubErr(e, 120);
  }
  return out;
}

// Trailing-window activity scan for Algorand: page AlgoNode's indexer back
// `days` days (newest first via `after-time`, 1000 records a page, bounded by
// the scan budget above —
// a busy wallet sets `truncated: true` and the totals are an honest floor,
// never an estimate). Mirrors stellarActivity's shape and honesty posture.
export async function algorandActivity(wallet, { days = 30, maxPages = SCAN_MAX_PAGES, budgetMs = SCAN_BUDGET_MS } = {}) {
  const out = { rail: "Algorand", wallet: wallet || null, days, buckets: [], totals: { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 }, truncated: false, error: null };
  if (!wallet) { out.error = "the Algorand receiving wallet is not configured on this server"; return out; }
  const ours = new Set([...OUR_ALGORAND_WALLETS, wallet]);
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const entries = [];
  try {
    let next = null;
    const until = scanDeadline(budgetMs);
    let more = false; // a cursor is still pending, i.e. we stopped early
    for (let page = 0; page < maxPages; page++) {
      // Walk the indexer bases (relay first when configured) — this loop used
      // to hardcode the direct Nodely host, silently bypassing both the env
      // override and the relay.
      const path =
        `/v2/accounts/${wallet}/transactions?asset-id=31566704&tx-type=axfer&limit=1000&after-time=${encodeURIComponent(cutoff)}` +
        (next ? `&next=${encodeURIComponent(next)}` : "");
      const res = await getJsonAcross(ALGORAND_INDEXER_BASES, path, { timeoutMs: 8000 });
      if (!res.ok) { out.error = res.error || `indexer HTTP ${res.status}`; return out; }
      const data = res.json || {};
      const txs = data?.transactions || [];
      // Cleared every iteration so that ANY exit path is honest: `more` means
      // "we stopped with a cursor still pending", and only the line that sets it
      // just before the deadline check can claim that. Carrying the flag across
      // iterations marked a walk that ran cleanly to the window edge as truncated.
      more = false;
      for (const t of txs) {
        const xfer = t["asset-transfer-transaction"];
        // Defense in depth, matching algorandRail's issuer check: re-verify
        // the ASA id + receiver per record even though the URL already
        // filters asset-id=31566704 — a filter regression must not let a
        // fake-ASA airdrop count as revenue.
        if (!xfer || xfer["asset-id"] !== 31566704 || xfer.receiver !== wallet) continue;
        const usd = Number(xfer.amount) / 1e6;
        const entry = {
          tx: `https://allo.info/tx/${t.id}`,
          when: t["round-time"] ? new Date(t["round-time"] * 1000).toISOString() : null,
          usd,
          from: t.sender || null,
        };
        entry.internal = entry.from != null && ours.has(entry.from);
        entries.push(entry);
      }
      next = data["next-token"] || null;
      if (!next) break;
      more = true;
      if (Date.now() >= until) break;
    }
    out.truncated = more;
  } catch (e) {
    out.error = pubErr(e, 120);
    return out;
  }
  // bucketStellarActivity is chain-agnostic (buckets {when, usd, from,
  // internal} entries by UTC day) — reused here rather than duplicated.
  const bucketed = bucketStellarActivity(entries, { days });
  out.buckets = bucketed.buckets;
  out.totals = bucketed.totals;
  return out;
}

// ---------------------------------------------------------------------------
// 30-day activity scanners for the /base /polygon /arbitrum /solana
// /robinhood market pages — same contract as stellarActivity/algorandActivity
// above: best-effort, never throws, identical output shape, reuses
// bucketStellarActivity (chain-agnostic bucketer) and isExternalPayment/
// OUR_*_WALLETS for the internal-canary flag. Missing data is ALWAYS
// acceptable (the caller renders "unavailable"); inventing data is NEVER
// acceptable.

// Parse one Alchemy `alchemy_getAssetTransfers` transfer record into
// { when, usd, from } — or null when it can't be trusted (no positive USD
// value). `value` arrives already decimal-normalized (Alchemy resolves the
// ERC-20 decimals server-side); `metadata.blockTimestamp` is ISO.
export function parseEvmTransfer(t) {
  if (!t) return null;
  const usd = Number(t.value);
  if (!Number.isFinite(usd) || usd <= 0) return null;
  const when = typeof t.metadata?.blockTimestamp === "string" ? t.metadata.blockTimestamp : null;
  const from = typeof t.from === "string" ? t.from.toLowerCase() : null;
  // uid + block are the incremental scan's identity and cursor: Alchemy's
  // uniqueId is per transfer (hash:log:N), so it survives the block overlap a
  // resumed scan re-reads, and blockNum is where the next scan starts.
  const uid = typeof t.uniqueId === "string" ? t.uniqueId : null;
  const block = Number.parseInt(t.blockNum, 16);
  return { when, usd: Number(usd.toFixed(6)), from, uid, block: Number.isFinite(block) ? block : null };
}

// Trailing-window activity scan for an EVM rail (base/polygon/arbitrum/
// robinhood) via Alchemy's alchemy_getAssetTransfers — newest first, paged
// via the response's `pageKey`, STOP once a transfer is older than the `days`
// cutoff, and otherwise at the scan budget above (which sets truncated).
// Public RPCs don't implement this method, so no ALCHEMY_API_KEY → immediate honest "unavailable" rather than
// a failed call per page.
/** How far back a resumed scan re-reads: two minutes of the chain's blocks
 *  at its live block time (src/chain-block-time.js; Base: 60 blocks at 2 s,
 *  600 at 200 ms). Enough that a transfer landing between two scans cannot
 *  fall in the gap, small enough to cost nothing. Duplicates are removed by
 *  uid, so overlap is free. */
export const RESUME_OVERLAP_SECONDS = 120;
export const resumeOverlapBlocks = (chainKey) => blocksForSeconds(chainKey, RESUME_OVERLAP_SECONDS);

/** Rows retained per wallet for a resume. The busiest wallet on Base holds
 *  ~30k in a 30-day window at ~150 bytes each; the cap bounds one pathological
 *  wallet rather than the normal case, and overflowing it costs that wallet a
 *  full rescan, never a wrong number. */
const SCAN_STATE_MAX_ENTRIES = 60_000;

/** Merge a resumed scan's new rows into what the previous scan kept, newest
 *  first, dropping duplicates by uid and anything now past the window.
 *  Exported for the guard: a wrong merge here double-counts silently. */
export function mergeScanEntries(fresh = [], prior = [], cutoff = 0) {
  const seen = new Set();
  const out = [];
  for (const e of [...fresh, ...prior]) {
    if (!e) continue;
    const ts = Date.parse(e.when || "");
    if (Number.isFinite(ts) && ts < cutoff) continue;   // outside the window now
    // A row with no uid cannot be deduplicated, so it is kept: that is only
    // reachable if the upstream stops sending uniqueId, and dropping rows
    // would be the worse failure.
    if (e.uid) { if (seen.has(e.uid)) continue; seen.add(e.uid); }
    out.push(e);
  }
  return out;
}

/** Pages a refresh may spend continuing a truncated scan's far end
 *  (EVM_ACTIVITY_FAR_PAGES). A wallet too busy to cover the window in one
 *  scan covers it over several refreshes instead of re-reading it from the
 *  top every time. */
const FAR_PAGES_PER_REFRESH = Math.max(1, Number(process.env.EVM_ACTIVITY_FAR_PAGES) || 5);

// Per-process counters for the operator view of /api/gateway-status.
const activityCounters = { scans: 0, cold: 0, resumed: 0, farContinued: 0, calls: 0, truncated: 0, failed: 0 };
export function evmActivityStatus() { return { ...activityCounters }; }

export async function evmActivity(chainKey, wallet, { days = 30, maxPages = SCAN_MAX_PAGES, budgetMs = SCAN_BUDGET_MS, prior = null, farPages = FAR_PAGES_PER_REFRESH } = {}) {
  const c = EVM[chainKey];
  const out = { rail: c?.label || chainKey, wallet: wallet || null, days, buckets: [], totals: { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 }, truncated: false, error: null };
  if (!c) { out.error = "unsupported chain"; return out; }
  if (!wallet) { out.error = "the receiving wallet is not configured on this server"; return out; }
  if (!process.env.ALCHEMY_API_KEY) { out.error = "activity source unavailable (no ALCHEMY_API_KEY)"; return out; }
  const alchemyUrl = c.rpcs[0]; // prepended first in EVM config above when the key is set
  const cutoff = Date.now() - days * 86_400_000;
  let rpcCalls = 0;
  activityCounters.scans++;
  const until = scanDeadline(budgetMs);

  // One newest-first walk of [fromBlock, toBlock]. Stops at the window's
  // cutoff (`reachedEnd`), at a block below `stopBelow` (caught up with what
  // a prior scan holds), when the source runs out (`reachedEnd`), or at the
  // page / clock bound with a cursor still pending (`more`).
  const walk = async ({ fromBlock = 0, toBlock = null, stopBelow = null, pages }) => {
    const rows = [];
    let pageKey, more = false, reachedEnd = false;
    for (let page = 0; page < pages; page++) {
      const params = {
        fromBlock: "0x" + fromBlock.toString(16), toBlock: toBlock == null ? "latest" : "0x" + toBlock.toString(16), toAddress: wallet, contractAddresses: [c.token],
        category: ["erc20"], withMetadata: true, excludeZeroValue: true, maxCount: "0x3e8", order: "desc",
        ...(pageKey ? { pageKey } : {}),
      };
      const res = await rpcCall([alchemyUrl], "alchemy_getAssetTransfers", [params], 8000);
      rpcCalls++; activityCounters.calls++;
      const transfers = res?.transfers || [];
      // Cleared every iteration so that ANY exit path is honest: `more` means
      // "we stopped with a cursor still pending", and only the line that sets it
      // just before the deadline check can claim that.
      more = false;
      if (!transfers.length) { reachedEnd = true; break; }
      let stop = false;
      for (const t of transfers) {
        const entry = parseEvmTransfer(t);
        if (!entry) continue;
        const ts = Date.parse(entry.when || "");
        if (Number.isFinite(ts) && ts < cutoff) { stop = true; reachedEnd = true; break; }
        if (stopBelow != null && Number.isFinite(entry.block) && entry.block < stopBelow) { stop = true; break; }
        entry.internal = entry.from != null && OUR_EVM_WALLETS.has(entry.from);
        rows.push(entry);
      }
      if (stop) break;
      pageKey = res?.pageKey || null;
      if (!pageKey) { reachedEnd = true; break; }
      more = true;
      if (Date.now() >= until) break;
    }
    return { rows, more, reachedEnd };
  };
  const oldestOf = (rows) => rows.reduce((m, e) => (Number.isFinite(e.block) && e.block < m ? e.block : m), Infinity);

  // RESUME. A prior scan still inside the window lets this one read only the
  // blocks after the newest one it saw (normally one page). A prior that was
  // TRUNCATED also covers a contiguous stretch from its newest block down to
  // `farBlock`; this scan then continues the far end below that block, a
  // bounded number of pages per refresh, until the window is covered. The
  // result stays `truncated` until the far end reaches the window's start,
  // so a partial count is never presented as complete.
  const priorOk = !!(prior && Number.isFinite(prior.newestBlock)
    && Array.isArray(prior.entries) && Number.isFinite(prior.at) && prior.at >= cutoff
    && (!prior.truncated || (Number.isFinite(prior.farBlock) && !prior.capped)));
  out.resumed = priorOk;
  let merged, farBlock = null, covered, capped = false;
  try {
    if (!priorOk) {
      activityCounters.cold++;
      const w = await walk({ pages: maxPages });
      merged = w.rows;
      covered = !w.more;
      if (!covered) farBlock = oldestOf(merged);
    } else {
      activityCounters.resumed++;
      // A state read back from the store keeps row ids only down to
      // `uidFloor`; the head read starts no lower, so no row is met twice
      // without its id.
      const startBlock = Math.max(0, prior.newestBlock - resumeOverlapBlocks(chainKey), Number.isFinite(prior.uidFloor) ? prior.uidFloor : 0);
      const head = await walk({ fromBlock: startBlock, stopBelow: startBlock, pages: maxPages });
      if (head.more) {
        // The head itself did not catch up with the prior's newest block, so
        // the two do not join: this scan stands alone, as a cold one would.
        merged = head.rows;
        covered = false;
        farBlock = oldestOf(merged);
      } else {
        merged = mergeScanEntries(head.rows, prior.entries, cutoff);
        covered = !prior.truncated;
        if (!covered) {
          farBlock = prior.farBlock;
          // The far end, from the oldest block the prior holds downward. That
          // block is read again (a page can end inside it); uids remove the
          // overlap. A failure here keeps what was read and stays truncated.
          if (Date.now() < until && farPages > 0) {
            activityCounters.farContinued++;
            try {
              const far = await walk({ fromBlock: 0, toBlock: prior.farBlock, pages: Math.min(farPages, maxPages) });
              merged = mergeScanEntries(merged, far.rows, cutoff);
              if (far.reachedEnd && !far.more) { covered = true; farBlock = null; }
              else if (far.rows.length) farBlock = Math.min(farBlock, oldestOf(far.rows));
            } catch { /* stays truncated; the next refresh continues from the same block */ }
          }
        }
      }
    }
  } catch (e) {
    activityCounters.failed++;
    out.error = pubErr(e, 120);
    return out;
  }
  // A wallet whose window holds more rows than a resume may keep is held at
  // the newest rows and stays truncated for good (no far-end continuation that
  // could never converge).
  if (merged.length > SCAN_STATE_MAX_ENTRIES) {
    merged = merged.slice(0, SCAN_STATE_MAX_ENTRIES);
    capped = true;
    if (covered) { covered = false; }
    farBlock = oldestOf(merged);
  }
  out.truncated = !covered;
  if (out.truncated) activityCounters.truncated++;
  const bucketed = bucketStellarActivity(merged, { days });
  out.buckets = bucketed.buckets;
  out.totals = bucketed.totals;
  out.rpcCalls = rpcCalls;
  // The state the NEXT scan resumes from. Non-enumerable so it never reaches a
  // response body, a cache file or a log line: it is tens of thousands of rows
  // on a busy wallet and is nobody's business but the scanner's.
  Object.defineProperty(out, "__scanState", {
    enumerable: false, value: {
      entries: merged,
      newestBlock: merged.reduce((m, e) => (Number.isFinite(e.block) && e.block > m ? e.block : m), prior && priorOk ? prior.newestBlock : -1),
      truncated: !!out.truncated,
      farBlock: out.truncated && Number.isFinite(farBlock) ? farBlock : null,
      capped,
      at: Date.now(),
    },
  });
  return out;
}

// A stored state (src/evm-activity-store.js) keeps row ids four overlaps deep.
setEvmActivityUidBlocks((chain) => (EVM[chain] ? 4 * resumeOverlapBlocks(chain) : 0));

// Base USDC (native Circle) contract.
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

// Base activity via CDP SQL: ONE server-side aggregation over base.events
// (decoded USDC Transfer logs) instead of paging up to 10k raw transfers over
// RPC. Fast (~0.5s) and COMPLETE — no 10k scan cap, so a busy seller's totals
// are exact, not a floor. Same output shape as evmActivity; callers fall back to
// evmActivity when this errors (no CDP creds, rejected query, timeout). Two
// parallel queries: per-day buckets + window totals (the window-wide DISTINCT
// buyer count isn't the sum of per-day uniques, so it needs its own aggregate).
// Injection-safe: wallet is regex-validated then lowercased, days is clamped to
// an integer, the contract + internal-wallet set are server-owned.
//
// Each query is metered upstream, and the figures are 30-day aggregates, so a
// wallet's answer is held BASE_SQL_HOLD_MS (an hour at least) for every
// reader in this process, with one refresh in flight per wallet and window;
// a failed read is held BASE_SQL_FAIL_HOLD_MS, so a failing wallet is not
// asked again on every view. `mayQuery` (the caller's paid-scan budget) is
// asked only when the queries would be sent: an answer served from the hold
// spends none of it. Declined, the answer says so in `error` and the caller
// falls back as on any other error.
export const BASE_SQL_HOLD_MS = Math.max(60 * 60_000, Number(process.env.BASE_ACTIVITY_SQL_HOLD_MS) || 0);
export const BASE_SQL_FAIL_HOLD_MS = 10 * 60_000;
const BASE_SQL_HOLD_MAX = 500;
const baseSqlHeld = new Map(); // "wallet|days" -> { at, out, failed, inFlight }
const baseSqlCounters = { sent: 0, held: 0, joined: 0, declined: 0 };
/** Counts since restart: query pairs sent, answers served from the hold, callers that joined a refresh, refreshes the caller declined. */
export function baseActivitySqlStatus() { return { ...baseSqlCounters, wallets: baseSqlHeld.size, holdMs: BASE_SQL_HOLD_MS }; }
/** Tests only. */
export function _resetBaseActivitySqlForTest() { baseSqlHeld.clear(); for (const k of Object.keys(baseSqlCounters)) baseSqlCounters[k] = 0; }
export async function baseActivityViaSql(wallet, { days = 30, now = Date.now(), mayQuery = null } = {}) {
  const out = { rail: "Base", wallet: wallet || null, days, buckets: [], totals: { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 }, truncated: false, error: null, source: "cdp-sql" };
  if (!wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) { out.error = "invalid wallet"; return out; }
  if (!cdpConfigured()) { out.error = "cdp not configured"; return out; }
  const D = Math.max(1, Math.min(Math.floor(days) || 30, 90));
  const key = `${wallet.toLowerCase()}|${D}`;
  let entry = baseSqlHeld.get(key);
  if (entry?.inFlight) { baseSqlCounters.joined++; return entry.inFlight; }
  if (entry && now - entry.at < (entry.failed ? BASE_SQL_FAIL_HOLD_MS : BASE_SQL_HOLD_MS)) { baseSqlCounters.held++; return entry.out; }
  if (typeof mayQuery === "function" && !mayQuery()) { baseSqlCounters.declined++; out.error = "paid scan declined"; return out; }
  if (!entry) {
    if (baseSqlHeld.size >= BASE_SQL_HOLD_MAX) baseSqlHeld.delete(baseSqlHeld.keys().next().value);
    entry = { at: 0, out: null, failed: false, inFlight: null };
    baseSqlHeld.set(key, entry);
  }
  const held = entry;
  held.inFlight = baseActivitySqlRead(wallet, D, out, now).then((res) => {
    held.at = now; held.out = res; held.failed = !!res.error;
    return res;
  }).finally(() => { held.inFlight = null; });
  return held.inFlight;
}
async function baseActivitySqlRead(wallet, D, out, now) {
  baseSqlCounters.sent++;
  const w = wallet.toLowerCase();
  const ours = [...OUR_EVM_WALLETS].map((a) => `'${String(a).replace(/[^0-9a-fx]/gi, "")}'`).join(",") || "''";
  const toS = (p) => `variantElement(${p}, 'String')`;
  const val = `toFloat64(variantElement(parameters['value'], 'UInt256')) / 1e6`;
  const from = `lower(${toS("parameters['from']")})`;
  const where = `address = '${BASE_USDC}' AND event_name = 'Transfer' AND action = 'added' AND lower(${toS("parameters['to']")}) = '${w}' AND block_timestamp >= now() - INTERVAL ${D} DAY`;
  const bucketSql = `SELECT toDate(block_timestamp) AS d, count() AS tx, round(sum(${val}),6) AS usd, uniqExact(${from}) AS buyers FROM base.events WHERE ${where} GROUP BY d ORDER BY d`;
  const totalSql = `SELECT count() AS tx, round(sum(${val}),6) AS usd, uniqExact(${from}) AS buyers, countIf(${from} IN (${ours})) AS itx, round(sumIf(${val}, ${from} IN (${ours})),6) AS iusd FROM base.events WHERE ${where}`;
  let bRows, tRows;
  try {
    [bRows, tRows] = await Promise.all([
      cdpSql(bucketSql, { cacheSeconds: 300 }),
      cdpSql(totalSql, { cacheSeconds: 300 }),
    ]);
  } catch (e) { out.error = pubErr(e, 140); return out; }
  const N = (x) => Number(x) || 0;
  // 0-fill a continuous day series (oldest→newest) so the chart x-axis is complete,
  // matching bucketStellarActivity's window shape.
  const byDate = new Map((bRows || []).map((r) => [String(r.d), r]));
  const DAY = 86_400_000;
  for (let i = D - 1; i >= 0; i--) {
    const date = new Date(now - i * DAY).toISOString().slice(0, 10);
    const r = byDate.get(date);
    out.buckets.push({ date, tx: N(r?.tx), usd: Number(N(r?.usd).toFixed(6)), buyers: N(r?.buyers) });
  }
  const t = (tRows && tRows[0]) || {};
  out.totals = {
    tx: N(t.tx), usd: Number(N(t.usd).toFixed(6)), buyers: N(t.buyers),
    internalTx: N(t.itx), internalUsd: Number(N(t.iusd).toFixed(6)),
  };
  // When these figures were read: a held answer says so on the page once it
  // is older than the market page's note threshold (activityAsOfNote).
  out.asOf = new Date(now).toISOString();
  return out;
}

// Parse one Solana getTransaction result into { when, usd, from } — `owner`'s
// inbound USDC for that tx, or null when nothing came in (outgoing/failed/
// non-USDC). Thin wrapper over the usdcDeltaForOwner/payerFromMeta helpers
// solanaRail already uses, generalized so the scan below doesn't duplicate
// the parse.
export function parseSolanaTransfer(txn, owner) {
  const usd = Number(usdcDeltaForOwner(txn?.meta, owner).toFixed(6));
  if (!(usd > 0)) return null;
  const from = payerFromMeta(txn?.meta, owner);
  const when = txn?.blockTime ? new Date(txn.blockTime * 1000).toISOString() : null;
  return { when, usd, from };
}

// Trailing-window activity scan, INCREMENTAL: the decoded rows and two
// cursors are kept between scans (in the page cache, and across restarts in
// src/solana-activity-store.js), so a scan reads only what it has not read.
//
// Solana's cost is per TRANSACTION, not per page: each signature inside the
// window needs its own getTransaction. The scan used to decode the whole
// window again on every refresh (every ten minutes a wallet was viewed) and
// again from nothing after every restart, leaning on a small shared cache of
// recent transactions that a busy wallet's window does not fit in. Now:
//   * the HEAD cursor (`newestSig`) is the newest signature already decoded.
//     A refresh asks for the signatures after it (`until`), decodes them
//     oldest first and moves the cursor with each one, so a refresh costs one
//     signatures read plus one transaction read per NEW payment;
//   * the FAR cursor (`farSig`) is the oldest signature decoded. A wallet too
//     busy to cover its window inside one scan's clock continues downward
//     from it on the next scan until the window is covered (`covered`),
//     instead of starting over;
//   * the wallet's USDC token account is kept, so it is looked up once.
// A cursor moves only past a transaction that was read (or that failed, in
// the node's own record): a read that fails stops that end of the scan there
// and the next scan retries it. One that fails in SOLANA_ACTIVITY_STUCK_SCANS
// scans in a row is skipped and counted, so a single unreadable transaction
// never holds a wallet's history open for good.
//
// Lanes (src/solana-history-rpc.js): every decode is a background read, the
// public lane first and queued for its slot (SOLANA_ACTIVITY_PUBLIC_WAIT_MS),
// the keyed lane only under the day's background share. A wallet never read
// before has a page view waiting on its first rows, so the first
// SOLANA_ACTIVITY_COLD_FAST_READS decodes of a cold scan do not queue (the
// public lane when its slot is open now, the keyed lane otherwise, still
// under the share); the rest of its window queues like any refresh. When the
// share is spent and the public lane is not answering, the scan keeps what it
// holds: `asOf` is when the head was last current and `refreshHeld` says
// the newest payments could not be read, so the chart is never passed off as
// fresher than it is.
//
// The clock (SOLANA_ACTIVITY_SCAN_BUDGET_MS) bounds one scan; it runs behind
// the page, which waits for a cold wallet only as long as it did before.
const envCount = (k, dflt) => (process.env[k] != null && String(process.env[k]).trim() !== "" && Number.isFinite(Number(process.env[k])) ? Math.max(0, Math.floor(Number(process.env[k]))) : dflt);
const SOLANA_ACTIVITY_SCAN_BUDGET_MS = Math.max(1000, Number(process.env.SOLANA_ACTIVITY_SCAN_BUDGET_MS) || 120_000);
const SOLANA_ACTIVITY_PUBLIC_WAIT_MS = envCount("SOLANA_ACTIVITY_PUBLIC_WAIT_MS", 10_000);
const SOLANA_ACTIVITY_COLD_FAST_READS = envCount("SOLANA_ACTIVITY_COLD_FAST_READS", 40);
const SOLANA_ACTIVITY_STUCK_SCANS = Math.max(1, Number(process.env.SOLANA_ACTIVITY_STUCK_SCANS) || 3);
const solanaActivityCounters = { scans: 0, cold: 0, resumed: 0, rejoined: 0, held: 0, heldForBudget: 0, txReads: 0, signatureReads: 0, accountReads: 0, skipped: 0 };
/** Counts since restart, for the operator view. */
export function solanaActivityStatus() { return { ...solanaActivityCounters }; }

const emptySolanaState = (ata = null) => ({ v: SOLANA_ACTIVITY_STATE_VERSION, ata, newestSig: null, farSig: null, covered: false, full: false, fullFloor: 0, headAt: 0, headHeld: null, skipped: 0, stuck: null, entries: [], at: 0 });

/**
 * The activity answer a scan state stands for (also how a stored state is
 * served before its first refresh in a new process). Pure but for the clock.
 */
export function solanaActivityView(wallet, state, { days = 30, now = Date.now(), headCurrent = !state?.headHeld, heldReason = state?.headHeld || null } = {}) {
  const out = { rail: "Solana", wallet: wallet || null, days, buckets: [], totals: { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 }, truncated: false, error: null };
  const cutoff = now - days * 86_400_000;
  const rows = [];
  for (const e of Array.isArray(state?.entries) ? state.entries : []) {
    const t = Date.parse(e?.when || "");
    if (!Number.isFinite(t) || t < cutoff) continue;
    rows.push({ when: e.when, usd: e.usd, from: e.from, internal: e.from != null && OUR_SOLANA_WALLETS.has(e.from) });
  }
  const bucketed = bucketStellarActivity(rows, { days, now });
  out.buckets = bucketed.buckets;
  out.totals = bucketed.totals;
  // A floor whenever the window is not covered or the newest payments are unread.
  out.truncated = !state?.covered || !!state?.full || !headCurrent;
  // When the newest payments were last read in full. Never the time of a scan
  // that could not read them.
  out.asOf = Number(state?.headAt) > 0 ? new Date(state.headAt).toISOString() : null;
  if (!headCurrent) { out.refreshHeld = true; out.heldReason = heldReason || "read"; }
  return out;
}

export async function solanaActivity(wallet, { days = 30, maxPages = SCAN_MAX_PAGES, maxTx = SOLANA_ACTIVITY_MAX_ENTRIES, budgetMs = SOLANA_ACTIVITY_SCAN_BUDGET_MS, prior = null, coldFastReads = SOLANA_ACTIVITY_COLD_FAST_READS, rpc = null, read = null } = {}) {
  const fail = (msg) => ({ rail: "Solana", wallet: wallet || null, days, buckets: [], totals: { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 }, truncated: false, error: msg });
  if (!wallet) return fail("the Solana receiving wallet is not configured on this server");
  const cutoff = Date.now() - days * 86_400_000;
  const call = rpc || ((method, params, timeoutMs) => rpcCall(SOLANA_RPCS, method, params, timeoutMs));
  const readTx = read || solanaHistoryRead;
  const priorOk = !!(prior && prior.v === SOLANA_ACTIVITY_STATE_VERSION && Array.isArray(prior.entries));
  solanaActivityCounters.scans++;
  if (priorOk) solanaActivityCounters.resumed++; else solanaActivityCounters.cold++;
  const laneOpts = { timeoutMs: 6000, background: true, maxWaitMs: SOLANA_ACTIVITY_PUBLIC_WAIT_MS, caller: priorOk ? "activity-refresh" : "activity-cold" };
  // A cold scan's first decodes do not queue for a public slot.
  let fastLeft = priorOk ? 0 : Math.max(0, Number(coldFastReads) || 0);
  // The prior state is never edited in place: a scan that fails leaves it as it was.
  let st = priorOk
    ? { ...emptySolanaState(), ...prior, stuck: prior.stuck ? { ...prior.stuck } : null, entries: prior.entries.filter((e) => Date.parse(e?.when || "") >= cutoff) }
    : emptySolanaState();
  const until = scanDeadline(budgetMs);
  let txBudget = maxTx;
  let capped = false, held = false, heldReason = null, progressed = false;
  const hold = (why) => { held = true; heldReason ||= why; };

  let tokenAccount = st.ata;
  if (!tokenAccount) {
    try {
      solanaActivityCounters.accountReads++;
      const res = await tokenAccountsByOwner((m, p) => call(m, p, 6000), wallet, { mint: USDC_SOL_MINT });
      const found = res?.value?.[0]?.pubkey || null;
      if (found) st.ata = found;
      tokenAccount = found || wallet;
    } catch (e) {
      if (!priorOk) return fail(pubErr(e, 120));
      hold("read");
    }
  }

  // One decode. True: the cursor may move past `s`. False: this end stops here.
  const decode = async (s) => {
    if (txBudget <= 0 || Date.now() >= until) { capped = true; return false; }
    txBudget--;
    let txn;
    try {
      solanaActivityCounters.txReads++;
      const args = [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }];
      if (fastLeft > 0) {
        fastLeft--;
        try { txn = await readTx("getTransaction", args, { ...laneOpts, blockTime: s.blockTime, maxWaitMs: 0 }); }
        catch (e) {
          // The share is spent: this read and the rest of the scan queue for the public lane.
          if (!e?.backgroundBudgetSpent) throw e;
          fastLeft = 0;
          txn = await readTx("getTransaction", args, { ...laneOpts, blockTime: s.blockTime });
        }
      } else txn = await readTx("getTransaction", args, { ...laneOpts, blockTime: s.blockTime });
    } catch (e) {
      // The background share is spent: nothing is wrong with this transaction.
      if (e?.backgroundBudgetSpent) { solanaActivityCounters.heldForBudget++; hold("budget"); return false; }
      const rec = st.stuck && st.stuck.sig === s.signature ? st.stuck : { sig: s.signature, n: 0 };
      rec.n++;
      if (rec.n < SOLANA_ACTIVITY_STUCK_SCANS) { st.stuck = rec; hold("read"); return false; }
      st.stuck = null; st.skipped++; solanaActivityCounters.skipped++;
      return true;
    }
    if (st.stuck?.sig === s.signature) st.stuck = null;
    const entry = parseSolanaTransfer(txn, wallet);
    if (entry) st.entries.push({ when: entry.when || (s.blockTime ? new Date(s.blockTime * 1000).toISOString() : null), usd: entry.usd, from: entry.from });
    return true;
  };
  const sigTime = (s) => (s.blockTime ? s.blockTime * 1000 : null);
  const signatures = async (opts) => {
    solanaActivityCounters.signatureReads++;
    const sigs = await call("getSignaturesForAddress", [tokenAccount, { limit: 1000, ...opts }], 8000);
    return Array.isArray(sigs) ? sigs : [];
  };

  // A state cut at the row cap dropped only rows older than the oldest it
  // kept (`fullFloor`). Once the window's edge has passed that time, every
  // dropped row is outside the window and the rows held cover it again.
  if (st.full && Number(st.fullFloor) > 0 && cutoff > st.fullFloor) { st.full = false; st.fullFloor = 0; st.covered = true; st.farSig = null; }
  // A state with a head but no far cursor and no covered window cannot be
  // continued without reading rows twice: it is read again from the top.
  if (st.newestSig && !st.covered && !st.full && !st.farSig) st = emptySolanaState(st.ata);
  let headCurrent = !held;
  try {
    // 1. THE HEAD: everything newer than the newest signature decoded.
    if (!held && st.newestSig) {
      headCurrent = false;
      const fresh = [];
      let before, joined = false;
      for (let page = 0; page < maxPages; page++) {
        const sigs = await signatures({ until: st.newestSig, ...(before ? { before } : {}) });
        let old = false, met = false;
        for (const s of sigs) {
          // A node that lists the cursor itself (one that does not honor
          // `until`) has reached what is already decoded.
          if (s.signature === st.newestSig) { met = true; break; }
          const tms = sigTime(s);
          // The cursor itself fell out of the window: what is newer covers it.
          if (tms != null && tms < cutoff) { old = true; break; }
          fresh.push(s);
        }
        if (old) { st.covered = true; st.full = false; st.farSig = null; joined = true; break; }
        if (met || sigs.length < 1000) { joined = true; break; }
        before = sigs[sigs.length - 1].signature;
        if (Date.now() >= until) break;
      }
      if (!joined && Date.now() >= until) {
        // The clock ended the listing: the state is kept and the next scan lists again.
        capped = true;
      } else if (!joined) {
        // More new signatures than one scan can list: the two ends do not
        // meet, so this scan stands alone, as a cold one does.
        solanaActivityCounters.rejoined++;
        st = emptySolanaState(st.ata);
      } else {
        let done = true;
        for (let i = fresh.length - 1; i >= 0; i--) {
          const s = fresh[i];
          if (!s.err && !(await decode(s))) { done = false; break; }
          st.newestSig = s.signature; progressed = true;
        }
        if (done) { headCurrent = true; st.headAt = Date.now(); }
      }
    }
    // 2. THE FAR END (and a cold wallet's whole walk): downward from the
    // oldest signature decoded until the window's edge or the end of history.
    if (!held && !capped && !st.full && (!st.covered || !st.newestSig)) {
      let before = st.newestSig ? st.farSig : null;
      far: for (let page = 0; page < maxPages; page++) {
        if (Date.now() >= until) { capped = true; break; }
        const sigs = await signatures(before ? { before } : {});
        if (!sigs.length) { st.covered = true; break; }
        for (const s of sigs) {
          const tms = sigTime(s);
          if (tms != null && tms < cutoff) { st.covered = true; break far; }
          if (!s.err && !(await decode(s))) break far;
          st.farSig = s.signature; progressed = true;
          // The first signature walked is the head: it was the newest when read.
          if (!st.newestSig) { st.newestSig = s.signature; st.headAt = Date.now(); headCurrent = true; }
        }
        if (sigs.length < 1000) { st.covered = true; break; }
        before = st.farSig;
      }
      // A wallet with no history at all is current as of this read.
      if (!st.newestSig && st.covered && !held) { st.headAt = Date.now(); headCurrent = true; }
    }
  } catch (e) {
    // A signatures read failed. With nothing held at all that is an error;
    // otherwise what was read survives and the next scan continues.
    if (!priorOk && !st.entries.length) return fail(pubErr(e, 120));
    hold("read");
  }
  if (held) solanaActivityCounters.held++;
  // A cold wallet whose first reads were all refused has nothing to show yet.
  if (!priorOk && !progressed && !st.covered) return fail(heldReason === "budget" ? "activity scan waiting for a read slot" : "activity scan could not read the chain");
  // A wallet whose window holds more rows than a state may keep is held at
  // the newest rows and is a floor (no far-end walk that could never end)
  // until the rows it dropped have left the window.
  if (st.entries.length > SOLANA_ACTIVITY_MAX_ENTRIES) {
    st.entries.sort((a, b) => Date.parse(b.when || "") - Date.parse(a.when || ""));
    st.entries.length = SOLANA_ACTIVITY_MAX_ENTRIES;
    st.full = true; st.covered = false;
    st.fullFloor = Math.max(Number(st.fullFloor) || 0, Date.parse(st.entries[st.entries.length - 1].when || "") || 0);
  }
  if (st.newestSig && !st.headAt) headCurrent = false;
  if (held && !st.headAt) headCurrent = false;
  st.at = Date.now();
  // Kept with the state, so the answer served from the store after a restart
  // says the same thing this one does.
  st.headHeld = headCurrent ? null : (held ? heldReason : capped ? "clock" : "read");
  const out = solanaActivityView(wallet, st, { days });
  // The state the NEXT scan resumes from. Non-enumerable, as the EVM scan's is.
  Object.defineProperty(out, "__scanState", { enumerable: false, value: st });
  return out;
}

// Parse one Blockscout (Etherscan-compatible) tokentx record into
// { when, usd, from } for inbound USDG to `wallet` — or null when it's
// outbound/to someone else. `value` is atomic units (6 decimals, verified
// live against the real USDG contract 2026-07-11); `timeStamp` is unix
// seconds.
export function parseRobinhoodTransfer(t, wallet) {
  if (!t || !wallet) return null;
  const to = typeof t.to === "string" ? t.to.toLowerCase() : null;
  if (to !== wallet.toLowerCase()) return null;
  const raw = Number(t.value);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const ts = Number(t.timeStamp);
  return {
    when: Number.isFinite(ts) ? new Date(ts * 1000).toISOString() : null,
    usd: Number((raw / 1e6).toFixed(6)),
    from: typeof t.from === "string" ? t.from.toLowerCase() : null,
  };
}

// Trailing-window activity scan for Robinhood Chain (USDG) via Blockscout's
// Etherscan-compatible tokentx API — there is no Alchemy/RPC path for this
// chain's activity (see evmActivity). One retry on failure: verified live
// 2026-07-11 that this endpoint occasionally answers "Something went wrong"
// for a perfectly valid wallet/contract pair and succeeds seconds later
// (transient, not a real error). The honesty signal this function keys on is
// `result` being an array vs. `null` — NOT the `status` field: "no transfers
// found" is ALSO status "0" but carries a valid empty `result: []`, so
// keying on `status` would misreport an empty wallet as a scan failure.
//
// HOST DECISION (2026-09-18 data-provider audit): Blockscout deprecated the
// per-instance APIs on 2026-07-01 in favour of `api.blockscout.com/{chain_id}/
// api/v2` with one key. Probed live that day for chain 4663: BOTH v2 paths
// (`/4663/api/v2/addresses/<w>/token-transfers` and the Etherscan-compatible
// `/4663/api?module=account&action=tokentx`) answer `402 {"error":"Proceed
// with API key or make a X402 payment to continue"}` keyless, and the legacy
// instance answered a Cloudflare challenge (403, HTML) from a residential IP -
// which is why a non-JSON answer below is reported as `Blockscout HTTP <status>`
// rather than thrown. The v2 move needs a Blockscout key (or paying their x402
// gate from the spending wallet, which this free revenue read must not do), so
// the legacy path STAYS and this note is the documentation; revisit when a
// key is on Railway (`BLOCKSCOUT_API_KEY` would be the switch).
export async function robinhoodActivity(wallet, { days = 30 } = {}) {
  const c = EVM.robinhood;
  const out = { rail: c.label, wallet: wallet || null, days, buckets: [], totals: { tx: 0, usd: 0, buyers: 0, internalTx: 0, internalUsd: 0 }, truncated: false, error: null };
  if (!wallet) { out.error = "the receiving wallet is not configured on this server"; return out; }
  const cutoff = Date.now() - days * 86_400_000;
  const url = `https://robinhoodchain.blockscout.com/api?module=account&action=tokentx&address=${encodeURIComponent(wallet)}&contractaddress=${encodeURIComponent(c.token)}`;
  const fetchOnce = async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Blockscout HTTP ${res.status}`);
    const data = await readJsonCapped(res, RPC_SCAN_MAX_BYTES, { background: true });
    if (!Array.isArray(data?.result)) throw new Error(String(data?.message || "unexpected response shape").slice(0, 80));
    return data.result;
  };
  let rows;
  try {
    try {
      rows = await fetchOnce();
    } catch {
      rows = await fetchOnce(); // one retry — this endpoint flaps transiently
    }
  } catch (e) {
    out.error = pubErr(e, 120);
    return out;
  }
  const entries = [];
  for (const t of rows) {
    const entry = parseRobinhoodTransfer(t, wallet);
    if (!entry) continue;
    const ts = Date.parse(entry.when || "");
    if (Number.isFinite(ts) && ts < cutoff) continue; // Blockscout order isn't guaranteed - filter, don't break
    entry.internal = entry.from != null && OUR_EVM_WALLETS.has(entry.from);
    entries.push(entry);
  }
  const bucketed = bucketStellarActivity(entries, { days });
  out.buckets = bucketed.buckets;
  out.totals = bucketed.totals;
  return out;
}

// 60s snapshot cache, serve-stale-while-revalidate: a fresh snapshot answers
// directly; a stale one answers IMMEDIATELY while a single deduped background
// refresh runs (the full seven-rail scan takes 10-30s on slow public RPCs —
// no pageview should wait for it, and concurrent expiries must not each
// launch their own scan). Only the very first call after boot has nothing to
// serve and awaits the scan — server.js warms it at boot to cover that too.
// `asOf` keeps any staleness honest.
let cached = null;
let cachedAt = 0;
let refreshing = null;

// The per-rail last-good carry-forward below used to live only in process
// memory, so every deploy wiped it — and the non-EVM rails' public endpoints
// throttle Railway's datacenter IP often enough that the FIRST read after a
// boot can fail, leaving that card on "unreachable" until a read succeeds.
// Persist the last-good rails as a state document (the state database, or a
// local file without one) and seed the carry-forward from it on boot: a
// redeploy is not evidence a chain went down. Best-effort top to bottom: a read/write
// failure just falls back to the old in-memory behavior. Carried-forward
// balances keep their original balanceAsOf, so the card honestly shows
// "live · cached" rather than a fake-fresh reading.
const LASTGOOD_PATH = join(dataRoot(), "revenue-lastgood.json");
const lastGoodDoc = createJsonDocument({ file: LASTGOOD_PATH, log: () => {} });
let diskLastGood = lastGoodDoc.loadSync(null); // first boot or unreadable: in-memory behavior
// onLoad also runs when a failed load's background re-read lands.
if (lastGoodDoc.backend === "pg") trackStoreReady(lastGoodDoc.load(null, { onLoad: (j) => { if (j && !diskLastGood) diskLastGood = j; } }));
function persistLastGood(rails) {
  try {
    const keep = rails
      .filter((r) => Number.isFinite(r.balance))
      .map((r) => ({ rail: r.rail, balance: r.balance, balanceAsOf: r.balanceAsOf || null, recent: (r.recent || []).slice(0, 10), lastInbound: r.lastInbound || null }));
    if (keep.length) void lastGoodDoc.save({ asOf: new Date().toISOString(), rails: keep });
  } catch { /* persistence must never break the snapshot */ }
}
// Snapshot freshness: 4 hours (was 60 minutes, 10 before that, 60 s before
// that). One refresh fans out a few hundred chunked eth_getLogs plus Solana
// reads across every rail, all through the metered keyed RPCs, and the page
// earns nothing. Visitor latency does not depend on this number:
// stale-while-revalidate below serves the cached object at once and refreshes
// in the background. What it sets is how old the rail balances and recent
// settles may be, on a surface that labels carried-forward data "live ·
// cached" and prints the read time. Revenue totals do not come from here: the
// revenue ledger (src/revenue-ledger.js) syncs every few minutes. Env override
// for ops experiments.
//
// The real fix is to stop re-scanning chains we already index - src/revenue-
// ledger.js persists every settlement - but that is a rewrite of where the
// snapshot's numbers come from, not a constant.
const SNAPSHOT_TTL_MS = REVENUE_SNAPSHOT_TTL_MS; // src/refresh-cadence.js: default 4 hours, REVENUE_SNAPSHOT_TTL_MS overrides

// ONE live scan for every container. Each replica kept its own snapshot and
// rescanned when its own TTL lapsed, so every scan ran once per replica, and
// every boot scanned again. With a state database the scan runs under a lease
// and the whole snapshot is saved as a document: a container whose copy is
// stale first adopts a saved snapshot younger than the TTL (a boot included),
// and only the lease holder scans; a container that finds the lease held
// keeps serving what it has and looks again shortly. Without a database each
// process scans on its own, as before.
const SHARED_RETRY_MS = 30_000;
// The most one refresh (the saved-copy read, the lease, the scan and the save)
// is waited on. Past it the refresh is abandoned and the next request starts
// a new one, so a read or a store call that never answers cannot hold the
// snapshot for good. Equal to the scan lease, so the lease a hung refresh
// holds has lapsed by then; well inside REVENUE_SNAPSHOT_GRACE_MS.
export const REVENUE_REFRESH_DEADLINE_MS = 10 * 60_000;
const SHARED_RECENT_ROWS = 50; // per rail, in the saved copy (the page lists far fewer)
const sharedSnapDoc = createJsonDocument({ name: "revenue-snapshot", log: () => {} });
const scanLeased = leased("revenue-snapshot-refresh", { ttlMs: REVENUE_REFRESH_DEADLINE_MS, failOpen: true, log: () => {} }, (fn) => fn());
let sharedRetryAt = 0;
function sharedSnapshotStore() {
  if (snapDeps.store !== undefined) return snapDeps.store;
  if (sharedSnapDoc.backend !== "pg") return null;
  return {
    read: async () => { const r = await sharedSnapDoc.read({ quiet: true }); return r?.ok && r.exists ? r.body : null; },
    save: (snap) => sharedSnapDoc.update(() => snap),
  };
}
/** The snapshot as it is saved for the other containers: recent rows capped. */
export function sharedSnapshotBody(snap) {
  return { ...snap, rails: (snap.rails || []).map((r) => (Array.isArray(r.recent) && r.recent.length > SHARED_RECENT_ROWS ? { ...r, recent: r.recent.slice(0, SHARED_RECENT_ROWS) } : r)) };
}
function sharedSnapshotFresh(s, now) {
  const at = Date.parse(s?.asOf || "");
  return Boolean(s && Array.isArray(s.rails) && Number.isFinite(at) && now - at < SNAPSHOT_TTL_MS && (!cached || at > cachedAt) && snapshotCoversLiveRails(s));
}
/** The rail labels the live scan reads now: every active EVM read-config
 *  (a gated rail once offered) plus the three non-EVM rails. */
export function liveScanRailLabels() {
  return [...scannedEvmKeys().map((k) => EVM[k].label), "Solana", "Stellar", "Algorand"];
}
/** Whether a snapshot carries a row for every rail the scan reads now. One
 *  taken before a rail was offered (a saved copy adopted at boot, or this
 *  process's own copy when the offer lands later) does not, and is due for a
 *  refresh whatever its age. */
export function snapshotCoversLiveRails(snap) {
  if (!snap || !Array.isArray(snap.rails)) return false;
  const have = new Set(snap.rails.map((r) => r && r.rail));
  return liveScanRailLabels().every((l) => have.has(l));
}
// How long past its due time a snapshot may go unrefreshed before the
// freshness word reads stale: the keep-warm tick runs every 5 minutes, each
// rail's read is bounded, and a refresh (and its scan lease) is abandoned after
// REVENUE_REFRESH_DEADLINE_MS, so three refreshes fit before it.
export const REVENUE_SNAPSHOT_GRACE_MS = 3 * REVENUE_REFRESH_DEADLINE_MS;
/**
 * The live snapshot's freshness as one word, never a number: "fresh" (inside
 * its period and covering every rail read now), "due" (past its period, or
 * missing a newly offered rail, inside the grace a refresh needs), "stale"
 * (past that grace: the refresh is not landing), "cold" (nothing read yet).
 */
export function revenueSnapshotFreshness(snap = cached, now = snapDeps.now()) {
  const at = Date.parse(snap?.asOf || "");
  if (!snap || !Number.isFinite(at)) return "cold";
  const age = now - at;
  const covers = snapshotCoversLiveRails(snap);
  if (age < SNAPSHOT_TTL_MS && covers) return "fresh";
  if (age >= SNAPSHOT_TTL_MS + REVENUE_SNAPSHOT_GRACE_MS) return "stale";
  if (!covers && now - (railsChangedAt || at) >= REVENUE_SNAPSHOT_GRACE_MS) return "stale";
  return "due";
}
const refreshCounters = { abandoned: 0 };
/** Refreshes abandoned at their deadline since boot (tests and the operator view). */
export function revenueRefreshStatus() { return { ...refreshCounters }; }
/** The revenueLive word on /api/gateway-status: this process's snapshot. */
export function revenueLiveStatus() {
  return { status: revenueSnapshotFreshness(cached, snapDeps.now()) };
}
async function refreshShared(opts) {
  const scan = snapDeps.scan || refreshSnapshot;
  const store = sharedSnapshotStore();
  // An abandoned refresh that lands late never replaces a newer snapshot.
  const keep = (s) => {
    if (!s || s === cached) return s;
    const at = Date.parse(s.asOf) || snapDeps.now();
    if (cached && at < cachedAt) return cached;
    cached = s; cachedAt = at;
    return s;
  };
  if (!store) return keep(await scan(opts));
  const adopt = async () => {
    try { const s = await store.read(); if (sharedSnapshotFresh(s, snapDeps.now())) return keep(s); } catch { /* a read failure falls through to the lease */ }
    return null;
  };
  const seen = await adopt();
  if (seen) return seen;
  const r = await (snapDeps.lease || scanLeased)(async () => {
    // Another container may have finished a scan while this one waited.
    const again = await adopt();
    if (again) return again;
    const s = keep(await scan(opts));
    if (s) await Promise.resolve(store.save(sharedSnapshotBody(s))).catch(() => false);
    return s;
  });
  if (r && r.skipped) { sharedRetryAt = snapDeps.now() + SHARED_RETRY_MS; return cached; }
  return r;
}
/** Tests only: replace the scan, the shared store (null = none), the lease and the clock. */
/** Whether the boot warm-ups of the revenue snapshot (a scan of every rail
 *  over public RPCs; server.js starts one at boot and keeps it warm on a
 *  tick) run. Off under X402_SYNC_ON_START=false (the switch every other boot
 *  reader of a chain RPC honors: the facilitator gas check, the late-settle
 *  reconcile, the leaderboard scan), under X402_INDEX_CRAWL=off (the offline
 *  test boots, which cannot turn the x402 init off and keep paid routes) and
 *  under REVENUE_WARMUP=off, so a booted test server never reaches a public
 *  chain RPC. A request for /revenue still scans on a cold cache. */
export function revenueWarmupEnabled(env = process.env) {
  const v = (k) => String(env[k] || "").trim().toLowerCase();
  return v("X402_SYNC_ON_START") !== "false" && v("X402_INDEX_CRAWL") !== "off" && v("REVENUE_WARMUP") !== "off";
}

export function _setRevenueSnapshotDepsForTest(d = {}) {
  Object.assign(snapDeps, { scan: null, store: undefined, lease: null, now: () => Date.now(), refreshDeadlineMs: null }, d);
  cached = null; cachedAt = 0; refreshing = null; sharedRetryAt = 0; refreshCounters.abandoned = 0;
}
const SCAN_REQUEST_DEADLINE_MS = parseInt(process.env.REVENUE_SCAN_DEADLINE_MS, 10) || 25_000;
const RAIL_DEADLINE_MS = parseInt(process.env.REVENUE_RAIL_DEADLINE_MS, 10) || 45_000;
const SCAN_TIMED_OUT = Symbol("revenue-scan-timeout");
export async function revenueSnapshot(opts) {
  const now = snapDeps.now();
  // A copy inside its period is served as is only while it covers every rail
  // the scan reads now: a rail offered after it was taken makes it due.
  if (cached && ((now - cachedAt < SNAPSHOT_TTL_MS && snapshotCoversLiveRails(cached)) || now < sharedRetryAt)) return cached;
  if (!refreshing) {
    const run = refreshShared(opts)
      // A failed scan keeps serving the last snapshot and tries again after a
      // short pause, not on every request.
      .catch(() => { sharedRetryAt = snapDeps.now() + SHARED_RETRY_MS; return cached; });
    // Bounded: a refresh past its deadline is abandoned (it may still land,
    // and keep() takes it only when it is newer) and the next request starts
    // a new one.
    let timer = null;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { refreshCounters.abandoned++; resolve(cached); }, snapDeps.refreshDeadlineMs ?? REVENUE_REFRESH_DEADLINE_MS);
      timer.unref?.();
    });
    const p = Promise.race([run, deadline]).finally(() => { clearTimeout(timer); if (refreshing === p) refreshing = null; });
    refreshing = p;
  }
  // Stale-while-revalidate: never block a visitor on the multi-chain scan if we
  // have anything to serve.
  if (cached) return cached;
  // Cold after a restart: the last good reading saved on the volume is served,
  // marked stale, while the scan runs (a cold page used to wait out the
  // deadline on every visit until the first scan finished).
  if (diskLastGood?.rails?.length) return lastGoodSnapshot(diskLastGood);
  // Cold cache (first request after a boot, before the background primer warms
  // it): wait for the scan, but NEVER past a hard deadline - a single throttled
  // rail must not hang /revenue past the edge-proxy timeout (the outage this
  // fixes). On deadline, throw so the route's own try/catch renders its graceful
  // fallback instead of a 502; the background scan keeps running and fills the
  // cache for the next request.
  const result = await Promise.race([
    refreshing,
    new Promise((resolve) => setTimeout(() => resolve(SCAN_TIMED_OUT), SCAN_REQUEST_DEADLINE_MS)),
  ]);
  if (result === SCAN_TIMED_OUT || !result) {
    const e = new Error("revenue snapshot is warming up - try again shortly");
    e.snapshotWarming = true;
    throw e;
  }
  return result;
}

/** A snapshot built from the saved last-good rails, every balance marked stale. */
export function lastGoodSnapshot(lg) {
  const rails = lg.rails.map((r) => ({ ...r, staleBalance: true, balanceAsOf: r.balanceAsOf || lg.asOf || null, error: null }));
  const totalUsd = rails.reduce((s, r) => s + (Number.isFinite(r.balance) ? r.balance : 0), 0);
  return {
    spec: "agent402-revenue/1",
    asOf: lg.asOf || null,
    stale: true,
    cacheSeconds: REVENUE_API_MAX_AGE_S,
    totalUsd: Number(totalUsd.toFixed(6)),
    windowExternalUsd: null,
    maxCallUsd: MAX_CALL_USD,
    rails,
    note: "The last good reading, saved before this server restarted, shown while a fresh read runs. Balances are marked stale with the time they were read; recent-window external totals return with the fresh read.",
  };
}

async function refreshSnapshot({ walletAddress, solanaWallet }) {
  const stellarWallet = (process.env.STELLAR_WALLET_ADDRESS || "").trim();
  const algorandWallet = (process.env.ALGORAND_WALLET_ADDRESS || "").trim();
  // Each rail is bounded as a whole, not only per request: a rail that pages
  // through many slow reads kept the whole snapshot from finishing, and a cold
  // /revenue then waited out its deadline on every visit (2026-10-01). A rail
  // past its bound reads as an error, so the carry-forward below keeps its
  // last good balance, marked stale.
  const bounded = (label, p) => Promise.race([
    p,
    new Promise((resolve) => setTimeout(() => resolve({ rail: label, balance: null, recent: [], error: `timed out after ${Math.round(RAIL_DEADLINE_MS / 1000)} s` }), RAIL_DEADLINE_MS).unref?.()),
  ]);
  const evm = (name) => bounded(EVM[name]?.label || name, evmRail(name, walletAddress));
  // Every EVM rail with an active read-config is read, a gated rail included
  // once it is offered (GATED_EVM above): the scan reads exactly the set
  // liveScanRailLabels() says a snapshot must cover.
  const evmKeys = scannedEvmKeys();
  const [evmRows, solana, stellar, algorand] = await Promise.all([
    Promise.all(evmKeys.map(evm)),
    bounded("Solana", solanaRail(solanaWallet)),
    bounded("Stellar", stellarRail(stellarWallet)),
    bounded("Algorand", algorandRail(algorandWallet)),
  ]);
  const byKey = Object.fromEntries(evmKeys.map((k, i) => [k, evmRows[i]]));
  const middle = evmKeys.filter((k) => k !== "base" && k !== "robinhood").map((k) => byKey[k]);
  const rails = [byKey.base, solana, ...middle, stellar, algorand, byKey.robinhood].filter(Boolean);
  // Per-rail last-good balance carry-forward. The non-EVM reads (Solana,
  // Stellar, Algorand) hit public endpoints that throttle Railway's datacenter
  // IP and intermittently time out; a wallet balance barely moves between
  // reads, so a transient timeout must NOT wipe a known balance to
  // "unreachable". If this read failed but the previous snapshot had a good
  // balance for the same rail, keep it and flag it stale (honest: it's the last
  // verified reading, timestamped). The next clean refresh replaces it. A rail
  // we've never read successfully stays null -> genuinely unreachable.
  // In-memory snapshot first (freshest), then the on-disk last-good from a
  // previous boot — so a redeploy doesn't demote a healthy rail to
  // "unreachable" just because its first post-boot read hit a throttled RPC.
  const prevRails = (cached?.rails?.length ? cached.rails : diskLastGood?.rails) || [];
  const now = new Date().toISOString();
  // Per-rail lastInbound carry-forward: the newest OBSERVED settle (tx + when)
  // survives scans whose window has simply aged past it. Without this, a
  // successfully-empty 6h scan wiped the evidence a daily settle happened,
  // while a FAILING scan kept it via the balance carry-forward - a working
  // RPC produced a worse page than a broken one (found live 2026-07-28: the
  // Optimism "daily canary" row read unavailable hours after a real settle).
  // The market pages' canary row keys off this, with its own 36h honesty cap.
  //
  // OUR OWN settles only (canary and volume runs). This row is published, and
  // a transaction hash resolves to its payer on chain, so an outside buyer's
  // payment never becomes the rail's public proof row. A carried-forward row
  // from before this rule (no `internal` marker) is dropped, not trusted.
  for (const r of rails) {
    const seen = newestOwnSettle(r.recent);
    const prev = prevRails.find((p) => p.rail === r.rail);
    if (seen) r.lastInbound = { when: seen.when, tx: seen.tx || null, usd: Number.isFinite(seen.usd) ? seen.usd : null, internal: true };
    else if (prev?.lastInbound?.internal === true) r.lastInbound = prev.lastInbound;
    else delete r.lastInbound;
  }
  for (const r of rails) {
    if (r.balance == null || r.error) {
      const prev = prevRails.find((p) => p.rail === r.rail);
      if (prev && Number.isFinite(prev.balance)) {
        r.balance = prev.balance;
        r.staleBalance = true;
        r.balanceAsOf = prev.balanceAsOf || cached?.asOf || diskLastGood?.asOf || null;
        if (!(r.recent && r.recent.length) && prev.recent) r.recent = prev.recent;
      }
    } else {
      r.balanceAsOf = now;
    }
  }
  persistLastGood(rails);
  saveWindowScans();
  const totalUsd = rails.reduce((s, r) => s + (Number.isFinite(r.balance) ? r.balance : 0), 0);
  const windowExternalUsd = rails.reduce((s, r) => s + (Number.isFinite(r.externalUsd) ? r.externalUsd : 0), 0);
  cached = {
    spec: "agent402-revenue/1",
    asOf: new Date().toISOString(),
    cacheSeconds: REVENUE_API_MAX_AGE_S,
    totalUsd: Number(totalUsd.toFixed(6)),
    windowExternalUsd: Number(windowExternalUsd.toFixed(6)),
    maxCallUsd: MAX_CALL_USD,
    rails,
    note: "Balances + recent inbound transfers, read live from public RPCs (best-effort per rail). totalUsd is the combined wallet balance (includes our own canary/test money); windowExternalUsd counts only classified external per-call payments in the recent scan windows. All figures are independently verifiable at the explorer links.",
  };
  cachedAt = Date.parse(cached.asOf);
  return cached;
}

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Friendly network label for display: rows recorded before a chain was in the
// name map store the raw CAIP-2 id (e.g. eip155:42220) — show "celo" instead.
const netName = (n) => ({ "eip155:42220": "celo", "eip155:143": "monad" })[n] || n;
// ---------------------------------------------------------------------------
// Two wires, one page. x402 (PAYMENT-SIGNATURE) and MPP (Authorization:
// Payment) are the two protocols this server settles; until 2026-08-18 the
// page was a 12-card x402-by-chain grid with MPP folded into one collapsed
// button at the very bottom. Both wires now get the same structure — an
// overview card each up top, then a by-rail section each with the SAME card
// language — while the numbers stay honest about scale (MPP is younger and
// mostly canary-proven so far; the page must not imply parity of volume).
// ---------------------------------------------------------------------------
const MPP_RAIL_META = {
  base: { label: "Base", asset: "USDC", how: "evm/charge via the shim → x402 settle", explorer: "https://basescan.org/address/", tx: "https://basescan.org/tx/" },
  celo: { label: "Celo", asset: "USDC", how: "evm/charge via the shim → x402 settle", explorer: "https://celoscan.io/address/", tx: "https://celoscan.io/tx/" },
  // The tokens the live tempo challenges name, read when the page renders.
  tempo: { label: "Tempo", get asset() { const l = (tempoDiscoveryInfo()?.currencies || []).map(tempoTokenLabel).filter(Boolean); return l.length ? l.join(" / ") : "USDC.e / pathUSD"; }, how: "native tempo/charge", explorer: "https://explore.tempo.xyz/address/", tx: "https://explore.tempo.xyz/tx/" },
  lightning: { label: "Lightning", asset: "BTC", how: "a Lightning invoice, paid before the run", paymentHash: true },
  // Card payments over MPP settle in US dollars, not a stablecoin.
  stripe: { label: "Card (MPP wire)", asset: "USD", how: "a card credential on an MPP call; card payments are counted separately under the headline" },
};
const mppRailLabel = (n) => MPP_RAIL_META[n]?.label || netName(n) || n;

// Wire overview: two equal cards. Numbers come from two different ledgers on
// purpose — x402's from the on-chain settlement ledger (allTime), MPP's from
// the sales ledger's wire attribution (mppSales) — and each card says which.
// Honest rail throughput without double counting: MPP on Base/Celo settles as
// on-chain USDC, so it is ALREADY inside the transfers-ledger inbound count;
// only Tempo (native MPP, NOT RPC-scanned by the revenue ledger) is additive.
// Summing all of mppSales().count over the inbound count would double-count
// every Base/Celo MPP settlement — the inflation the adoption framing exists
// to avoid. tempo key confirmed against /api/revenue/mpp.
export function railThroughput(snap) {
  const onchain = Number(snap.allTime?.allTimeInboundCount || 0);
  const tempoMpp = Number(snap.mpp?.rails?.tempo?.count || 0);
  // Circle Gateway batched settlements (off chain, from the sales ledger; the
  // withdrawal mint is not a ledger row, src/revenue-ledger.js).
  const gatewayBatched = Number(snap.allTime?.gatewayBatched?.count || 0);
  // Lightning sales on every wire (x402 lnbtc, L402, MPP), from the sales
  // ledger: no chain carries them, and the MPP count above is Tempo only.
  const lightning = Number(snap.allTime?.lightning?.count || 0);
  return { onchain, tempoMpp, gatewayBatched, lightning, total: onchain + tempoMpp + gatewayBatched + lightning };
}

// MPP by rail - one row per rail that settles over the wire (offered-but-quiet
// rails included, so a rail with zero settlements shows as live-and-waiting).
// The page is PUBLIC, so it renders the same aggregate /api/revenue/mpp serves
// unauthenticated callers - a per-settlement list pairing tool with price is a
// purchase feed. Count 0 and "rows withheld" are different statements; this
// table only ever makes the first when it is true.
// A rail whose MPP payment settles through x402 (the evm/charge shim) is
// already in the x402 table's External $, so it shows a pointer, not a second
// dollar figure; Tempo and Stripe settle off that ledger and show their own.
function mppExternalUsdCell(n, r) {
  if (/x402 settle/.test(MPP_RAIL_META[n]?.how || "")) return `<span style="color:var(--muted);" title="Settled as x402 on-chain USDC: counted in the x402 table's External $">in x402</span>`;
  if (r.externalUsd == null) return "-";
  return `$${Number(r.externalUsd).toFixed(Number(r.externalUsd) >= 1 ? 2 : 3)}`;
}

// The wallet each MPP rail pays into: Base and Celo settle to the x402
// treasury (the same address the x402 table links), Tempo to its own
// recipient. Card has no public ledger.
function mppWallets(rails) {
  const byLabel = (label) => (Array.isArray(rails) ? rails.find((r) => r && r.rail === label && r.wallet)?.wallet : null) || null;
  return { base: byLabel("Base"), celo: byLabel("Celo"), tempo: tempoSelfRecipient() };
}
function mppRailsSection(mpp, { wallets = {} } = {}) {
  const count = Number(mpp?.count || 0);
  const rails = { ...(mpp?.rails || {}) };
  if (!Object.keys(rails).length && mpp?.byNetwork) {
    for (const [n, c] of Object.entries(mpp.byNetwork)) rails[n] = { count: c, external: null, lastAt: null, txs: [] };
  }
  for (const n of Object.keys(MPP_RAIL_META)) if (!rails[n]) rails[n] = { count: 0, external: 0, externalUsd: 0, lastAt: null, txs: [] };
  const entries = Object.entries(rails).sort((a, b) => (b[1].count - a[1].count) || a[0].localeCompare(b[0]));
  const rows = entries.map(([n, r]) => {
    const meta = MPP_RAIL_META[n] || { label: mppRailLabel(n), asset: "USDC", how: "" };
    // Explorer: the rail's newest settlement on its block explorer (the
    // transaction page shows the transfer itself), with the receiving wallet's
    // page as the fallback when no transaction is on record. Card payments
    // have no public ledger.
    const addr = wallets[n] || null;
    const newestTx = Array.isArray(r.txs) ? r.txs.find((t) => /^0x[0-9a-fA-F]{64}$/.test(String(t || ""))) : null;
    const proof = meta.tx && newestTx
      ? `<a href="${esc(meta.tx + newestTx)}" rel="noopener" title="newest settlement ${esc(newestTx)}">tx ${esc(newestTx.slice(0, 8))}…${esc(newestTx.slice(-4))}</a>`
      : meta.explorer && addr
        ? `<a href="${esc(meta.explorer + addr)}" rel="noopener" title="${esc(addr)}">${esc(addr.slice(0, 6))}…${esc(addr.slice(-4))}</a>`
        : meta.paymentHash ? lightningHashCell(Array.isArray(r.txs) ? r.txs.find(isPaymentHash) : null)
        : n === "stripe" ? `<span style="color:var(--muted);">card, no public ledger</span>` : `<span style="color:var(--muted);">-</span>`;
    // The newest settlement's date, marked "ours" as in the x402 table: it is
    // ours when it is newer than the rail's newest outside settlement. A tie,
    // or a rail with no split on record, is never labelled ours.
    const lastMs = Date.parse(r.lastAt || "");
    const ours = Number.isFinite(lastMs) && r.external != null && (!r.lastExternalAt || lastMs > Date.parse(r.lastExternalAt));
    const last = Number.isFinite(lastMs)
      ? `${esc(String(r.lastAt).slice(0, 10))}${ours ? ` <span style="color:var(--muted);">· ours</span>` : ""}`
      : '<span style="color:var(--muted);">offered, no settlement yet</span>';
    return `<tr>
      <td><strong>${esc(meta.label)}</strong> <span style="color:var(--muted);">${esc(meta.asset)}</span></td>
      <td class="num">${Number(r.count).toLocaleString()}</td>
      <td class="num">${r.external != null ? Number(r.external).toLocaleString() : "-"}</td>
      <td class="num">${mppExternalUsdCell(n, r)}</td>
      <td>${last}</td>
      <td>${proof}</td>
    </tr>`;
  }).join("\n");
  return `
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:var(--sp-3);flex-wrap:wrap;margin:var(--sp-7) 0 var(--sp-1);">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.01em;margin:0;">MPP wire <span style="color:var(--muted);font-weight:400;">· by rail</span></h2>
      <span class="ml-meta" style="margin:0;font-size:var(--fs-xs);color:var(--muted);"><span><strong style="color:var(--ink);">${count.toLocaleString()}</strong> settlement${count === 1 ? "" : "s"} over <code>Authorization: Payment</code></span><span><a href="/api/revenue/mpp" class="ml-tap">/api/revenue/mpp</a></span></span>
    </div>
    <div class="rv-tablewrap"><table class="rv-table">
      <thead><tr><th>Rail</th><th class="num">Settlements</th><th class="num">External</th><th class="num">External $</th><th>Last settled</th><th>Explorer</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p style="font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-2) 0 0;">Settlements count ours too; on Base and Celo an MPP payment settles as USDC through x402, so its dollars are already in the x402 table above, while Tempo and card payments are counted here.</p>`;
}

// Lightning: no chain to read, so its figures come from the sale records
// (sales-ledger.js lightningSales), and its proof is our own newest payment's
// hash, shown as text: Lightning has no public explorer to link.
const isPaymentHash = (h) => /^[0-9a-f]{64}$/i.test(String(h || ""));
function lightningHashCell(hash) {
  return isPaymentHash(hash)
    ? `<span title="payment hash ${esc(hash)}">hash ${esc(hash.slice(0, 8))}…${esc(hash.slice(-4))}</span>`
    : `<span style="color:var(--muted);">no explorer</span>`;
}
const lightningWire = (ln, wire) => ln?.byWire?.[wire] || null;
/** Is a Lightning wire's row shown: offered now, or a sale on record. */
const lightningWireShown = (ln, wire) => Number(lightningWire(ln, wire)?.count || 0) > 0 || ln?.offered?.[wire] === true;
// The newest settlement's date, "ours" as the MPP table decides it.
function lightningLastCell(e) {
  const lastMs = Date.parse(e?.lastAt || "");
  if (!Number.isFinite(lastMs)) return '<span style="color:var(--muted);">offered, no settlement yet</span>';
  const ours = !e.lastExternalAt || lastMs > Date.parse(e.lastExternalAt);
  return `${esc(String(e.lastAt).slice(0, 10))}${ours ? ` <span style="color:var(--muted);">· ours</span>` : ""}`;
}
// L402: Lightning paid over Authorization: L402, neither x402 nor MPP. Its own
// section, the MPP table's columns; the wrapper is always there so the live
// refresh can fill it.
export function l402Section(ln) {
  if (!lightningWireShown(ln, "l402")) return "";
  const e = lightningWire(ln, "l402") || { count: 0, external: 0, externalUsd: 0 };
  const count = Number(e.count || 0);
  const usd = Number(e.externalUsd || 0);
  return `
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:var(--sp-3);flex-wrap:wrap;margin:var(--sp-7) 0 var(--sp-1);">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.01em;margin:0;">L402 wire <span style="color:var(--muted);font-weight:400;">· by rail</span></h2>
      <span class="ml-meta" style="margin:0;font-size:var(--fs-xs);color:var(--muted);"><span><strong style="color:var(--ink);">${count.toLocaleString()}</strong> settlement${count === 1 ? "" : "s"} over <code>Authorization: L402</code></span></span>
    </div>
    <div class="rv-tablewrap"><table class="rv-table">
      <thead><tr><th>Rail</th><th class="num">Settlements</th><th class="num">External</th><th class="num">External $</th><th>Last settled</th><th>Explorer</th></tr></thead>
      <tbody><tr>
      <td><strong>Lightning</strong> <span style="color:var(--muted);">BTC</span></td>
      <td class="num">${count.toLocaleString()}</td>
      <td class="num">${Number(e.external || 0).toLocaleString()}</td>
      <td class="num">${usd === 0 ? "$0" : `$${usd.toFixed(usd >= 1 ? 2 : 3)}`}</td>
      <td>${lightningLastCell(e)}</td>
      <td>${lightningHashCell(e.ownHash)}</td>
    </tr></tbody>
    </table></div>
    <p style="font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-2) 0 0;">Settlements count ours too; each is paid in sats and counted once, at the dollar price it was sold for, from our sale records.</p>`;
}

// Decide monitor: outside use of the paid planner and its execute route.
// Aggregates from the sales ledger (decideSales), all rails, ours counted
// apart. The page is public, so no per-call rows.
export function decideSection(d) {
  if (!d?.allTime) return "";
  const rows = [["decide", "Plans", "POST /api/decide"], ["decide-execute", "Runs", "POST /api/decide/execute"]].map(([k, label, route]) => {
    const a = d.allTime[k] || {}, w = d.window?.[k] || {};
    const money = (n) => `$${Number(n || 0).toFixed(Number(n || 0) >= 1 ? 2 : 3)}`;
    return `<tr>
      <td><strong>${esc(label)}</strong> <span style="color:var(--muted);"><code>${esc(route)}</code></span></td>
      <td class="num">${Number(a.count || 0).toLocaleString()}</td>
      <td class="num">${Number(a.external || 0).toLocaleString()}</td>
      <td class="num">${money(a.externalUsd)}</td>
      <td class="num">${Number(w.external || 0).toLocaleString()}</td>
      <td class="num">${Number(w.externalBuyers || 0).toLocaleString()}</td>
      <td>${a.lastExternalAt ? esc(String(a.lastExternalAt).slice(0, 13)) + "Z" : '<span style="color:var(--muted);">no outside buy yet</span>'}</td>
    </tr>`;
  }).join("\n");
  return `
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:var(--sp-3);flex-wrap:wrap;margin:var(--sp-7) 0 var(--sp-1);">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.01em;margin:0;">Decide <span style="color:var(--muted);font-weight:400;">· plans and runs</span></h2>
      <span style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);"><a href="/api/revenue/decide" class="ml-tap">/api/revenue/decide</a></span>
    </div>
    <div class="rv-tablewrap"><table class="rv-table">
      <thead><tr><th>Route</th><th class="num">Settlements</th><th class="num">External</th><th class="num">External $</th><th class="num">External, ${Number(d.days || 30)}d</th><th class="num">Buyers, ${Number(d.days || 30)}d</th><th>Last outside buy</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p style="font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-2) 0 0;">Paid use of the planner and its execute route on every rail, ours included in Settlements; External $ is what outside buyers paid for the plan or the run, not the pass-through payments a run makes to outside sellers.</p>`;
}

// Revenue chart — stacked-by-chain daily/cumulative series from
// /api/revenue/daily. Hand-rolled SVG, no libraries. Palette: the validated
// 8-slot categorical set (dataviz skill reference; both modes pass the
// six-check validator on this site's surfaces — light carries a contrast WARN
// whose relief is the table view below). Chains map to slots by ENTITY, fixed
// forever (never repainted by filters); chains outside the named seven fold
// into "Other" (slot 8).
// Exported for scripts/test-revenue-chart.js — the free-tier lane has
// invariants (never under Revenue $, never a chain colour) worth testing
// without standing up a full revenue snapshot.
// The date-range control and the window's totals, rendered on the server so
// the first paint already shows the chosen window. Presets and the custom
// form are plain GET links and a GET form (they work with no script); the
// chart script takes them over to switch without a reload. `range` is
// { window, firstDay, today, notice, totals } from server.js; without it the
// chart renders every day the series holds, as it always has.
export function revenueRangeControl(range) {
  const w = range?.window;
  if (!w) return "";
  const chips = Object.keys(REVENUE_RANGE_PRESETS).map((k) => {
    const on = w.preset === k;
    return `<a class="btn btn-secondary btn-sm rvr-chip" href="/revenue?range=${esc(k)}#rvz" data-range="${esc(k)}"${on ? ' aria-current="true"' : ""}>${esc(REVENUE_RANGE_PRESET_LABELS[k])}</a>`;
  }).join("");
  const t = range.totals;
  const money = (n) => `$${Number(n || 0).toFixed(2)}`;
  const totals = t ? `<p class="rvr-totals" id="rvzTotals" aria-live="polite"><span>In this range:</span><span><strong>${Number(t.externalPayments).toLocaleString("en-US")}</strong> external payment${t.externalPayments === 1 ? "" : "s"}</span><span><strong>${money(t.externalUsd)}</strong> revenue (x402 rails + Tempo MPP)</span><span><strong>${Number(t.settlements).toLocaleString("en-US")}</strong> settlement${t.settlements === 1 ? "" : "s"}, ours included</span><span><strong>${Number(t.buyers).toLocaleString("en-US")}</strong> distinct buyer${t.buyers === 1 ? "" : "s"}</span></p>` : "";
  const min = range.firstDay ? ` min="${esc(range.firstDay)}"` : "";
  const max = range.today ? ` max="${esc(range.today)}"` : "";
  return `
    <div class="rvr" id="rvzRange">
      <div class="rvr-chips" role="group" aria-label="Date range">${chips}</div>
      <form class="rvr-custom" id="rvzRangeForm" method="get" action="/revenue#rvz">
        <label>From <input type="date" name="from" value="${esc(w.from)}"${min}${max} required></label>
        <label>To <input type="date" name="to" value="${esc(w.to)}"${min}${max} required></label>
        <button class="btn btn-secondary btn-sm" type="submit">Apply</button>
      </form>
    </div>
    ${range.notice ? `<p class="rvr-note" id="rvzRangeNotice">That range could not be read (${esc(range.notice)}), so this shows the default.</p>` : ""}
    <p class="rvr-window" id="rvzWindow">Showing <span class="rvr-hold"><strong id="rvzWindowText">${esc(windowLabel(w))}</strong>.</span> Cumulative lines start at zero on the first day shown; distinct buyers to date are all-time. The headline figures above and the tables below are all-time.</p>
    ${totals}`;
}

export function revenueChartSection(range = null) {
  const w = range?.window || null;
  const rangeAttrs = w ? ` data-from="${esc(w.from)}" data-to="${esc(w.to)}" data-preset="${esc(w.preset || "")}" data-first="${esc(range.firstDay || "")}" data-today="${esc(range.today || "")}"` : "";
  // Each chain's official name (src/rails.js), read by the chart's legend and
  // table; the series stay keyed on the chain key.
  // Past sales on a retired rail arrive as one "retired" row while folded
  // (foldRetiredDays), named here like any chain.
  const chainNames = { ...Object.fromEntries(liveRails().map((r) => [railKey(r), r.name])), [RETIRED_NETWORKS_KEY]: RETIRED_NETWORKS_LABEL };
  return `
  ${STYLE_OPEN}
  /* design-tokens: off-start (categorical chart series, a data-viz palette pinned by test-theme.js) */
  .rvz{--s1:#3987e5;--s2:#d95926;--s3:#199e70;--s4:#c98500;--s5:#d55181;--s6:#008300;--s7:#9085e9;--s8:#e66767;--sfree:#9aa0aa;--stempo:#0ea5b8;--snewbuyers:#199e70;--sretbuyers:#9085e9;--scumbuyers:#3987e5;--vsurf:var(--card)}
  /* design-tokens: off-end */
  .rvz{border:1px solid var(--hairline);background:var(--card);padding:var(--sp-4h) var(--sp-4h);margin:0 0 var(--sp-5);border-radius:var(--radius);}
  .rvz-controls{display:flex;gap:var(--sp-3h);flex-wrap:wrap;align-items:center;margin-bottom:var(--sp-3h)}
  /* The four filter groups sit two by two (one column on a phone), so no group is left alone on a row. */
  .rvz-adv .rvz-controls{display:grid;grid-template-columns:repeat(2,max-content);justify-content:start}
  @media (max-width:640px){.rvz-adv .rvz-controls{grid-template-columns:minmax(0,1fr)}}
  /* On a phone the widest row of segments fits its card: tighter side padding, and a row still too wide scrolls in place. */
  @media (max-width:480px){.rvz-seg button{padding:var(--sp-1) var(--sp-2)}}
  .rvz-legend{display:flex;gap:var(--sp-3);flex-wrap:wrap;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);margin:var(--sp-2) 0 0}
  .rvz-legend span{display:inline-flex;align-items:center;gap:var(--sp-1);white-space:nowrap}
  .rvz-legend i{width:10px;height:10px;display:inline-block}
  .rvz-tip-sw{display:inline-block;width:var(--sp-2);height:var(--sp-2);margin-right:var(--sp-1)}
  .rvz-tip-sub{padding-left:var(--sp-3);color:var(--muted)}
  .rvz-tip-total{border-top:1px dashed var(--panel-rule-2);margin-top:var(--sp-1)}
  .rvz-muted{color:var(--muted)}
  .rvz-note{font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-2);}
  .rvz-tip{position:absolute;pointer-events:none;background:var(--panel);color:var(--on-panel);border:1px solid var(--hairline);font-family:var(--font-mono);font-size:var(--fs-xs);line-height:1.6;padding:var(--sp-2) var(--sp-3);display:none;z-index:5;max-width:260px;border-radius:var(--radius);}
  .rvz-wrap{position:relative}
  .rvz-empty{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted);padding:var(--sp-6) 0;text-align:center}
  .rvz details{margin-top:var(--sp-3);font-size:var(--fs-sm)}
  .rvz details.rvz-adv{margin-top:0}
  .rvz details summary{cursor:pointer;font-family:var(--font-mono);color:var(--muted)}
  .rvz table{border-collapse:collapse;font-family:var(--font-mono);font-size:var(--fs-xs);margin-top:var(--sp-2);width:100%}
  .rvz th,.rvz td{border:1px solid var(--dash);padding:var(--sp-0h) var(--sp-2);text-align:right}
  .rvz th:first-child,.rvz td:first-child{text-align:left}${w ? `
  .rvr{display:flex;gap:var(--sp-3);flex-wrap:wrap;align-items:center;justify-content:space-between;margin:var(--sp-3) 0 var(--sp-2)}
  .rvr-chips{display:flex;gap:var(--sp-2);flex-wrap:wrap}
  /* A phone has no room for the five ranges on one row: three to a row, so the last row holds two, never one alone. */
  @media (max-width:560px){.rvr-chips{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}.rvr-chip{justify-content:center}}
  .rvr-chip{padding:var(--sp-1) var(--sp-3)}
  .rvr-chip[aria-current="true"]{border-color:var(--ink);box-shadow:inset 0 -2px 0 var(--accent);font-weight:600}
  .rvr-chip:focus-visible,.rvr-custom input:focus-visible,.rvr-custom button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .rvr-custom{display:flex;gap:var(--sp-2);flex-wrap:wrap;align-items:center;margin:0}
  .rvr-custom label{display:inline-flex;gap:var(--sp-1);align-items:center;font-size:var(--fs-sm);color:var(--muted)}
  .rvr-custom input{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);background:var(--card);border:1px solid var(--control);border-radius:var(--radius);padding:var(--sp-1) var(--sp-2);min-width:0}
  .rvr-custom button{padding:var(--sp-1) var(--sp-3)}
  .rvr-totals{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);margin:0 0 var(--sp-2)}
  /* Notes and the window line are sentences: the body face (DESIGN.md "Captions are prose"). */
  .rvr-window,.rvr-note{font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin:0 0 var(--sp-2)}
  /* The period stays with the window's dates; the dates themselves may wrap. */
  .rvr-hold{white-space:nowrap}.rvr-hold strong{white-space:normal}
  .rvr-totals{color:var(--ink);font-variant-numeric:tabular-nums;display:flex;flex-wrap:wrap;row-gap:var(--sp-1)}
  .rvr-totals>span{white-space:nowrap}${sepRowCss(".rvr-totals", 8)}.rvr-totals>span::before{color:var(--muted)}
  @media (max-width:359px){.rvr-totals>span,.rvr-window strong{white-space:normal}}
  /* The label and the first figure carry no dot; the label sits 6px before the figure. */
  .rvr-totals>span:first-child{margin-left:0;padding-left:0;margin-right:calc(var(--sp-1) - var(--sp-4) - 1ch)}.rvr-totals>span:first-child::before,.rvr-totals>span:nth-child(2)::before{content:none}
  .rvr-note{color:var(--warn)}
  @media (max-width:520px){.rvr-custom label{flex:1 1 130px}.rvr-custom input{flex:1 1 auto;width:100%}}` : ""}
  </style>
  <div class="rvz" id="rvz"${rangeAttrs} data-chains="${esc(JSON.stringify(chainNames))}">
    <div style="display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:var(--sp-2);">
      <span style="font-weight:800;font-size:var(--fs-lg);">Over time <span class="ml-meta" style="display:inline-flex;margin:0 0 0 var(--sp-2);font-size:var(--fs-xs);color:var(--muted);font-weight:400;"><span>by chain</span><span>external only unless you widen it</span></span></span>
      <a id="rvzRaw" href="/api/revenue/daily${w ? `?from=${esc(w.from)}&amp;to=${esc(w.to)}` : ""}" class="ml-tap" style="font-family:var(--font-mono);font-size:var(--fs-xs);">raw data →</a>
    </div>${revenueRangeControl(range)}
    <div class="rvz-controls" style="margin-top:var(--sp-3)">
      <span class="rvz-seg ml-seg" id="rvzMode"><button data-v="cum" class="on">Cumulative</button><button data-v="daily">Daily</button><button data-v="weekly">Weekly</button><button data-v="monthly">Monthly</button></span>
      <span class="rvz-seg ml-seg" id="rvzMetric"><button data-v="usd" class="on">Revenue $</button><button data-v="tx">Transactions</button><button data-v="buyers">Buyers</button></span>
    </div>
    <details class="rvz-adv" style="margin:0 0 var(--sp-3);">
      <summary class="ml-tap">filters: scope, wire, tier</summary>
      <div class="rvz-controls" style="margin-top:var(--sp-2)">
        <span class="rvz-seg ml-seg" id="rvzScope"><button data-v="ext" class="on">External</button><button data-v="int">Internal (canary)</button><button data-v="both">Both</button></span>
        <span class="rvz-seg ml-seg" id="rvzWire"><button data-v="all" class="on">All wires</button><button data-v="x402">x402</button><button data-v="mpp">MPP</button></span>
        <span class="rvz-seg ml-seg" id="rvzTraffic"><button data-v="paid" class="on">Paid</button><button data-v="free">Free (PoW)</button><button data-v="both">Both</button></span>
        <span class="rvz-seg ml-seg" id="rvzSettle"><button data-v="all" class="on">All revenue</button><button data-v="sor">SOR (self-funded)</button><button data-v="direct">Direct</button></span>
      </div>
    </details>
    <p id="rvzBuyersNote" class="rvz-note" style="display:none;"></p>
    <p id="rvzFreeNote" class="rvz-note" style="display:none;"></p>
    <p id="rvzScopeNote" hidden class="rvz-note"></p>
    <p id="rvzWireNote" class="rvz-note" style="display:none;">MPP-wire settlements are identified by tx hash from the sales ledger, which began recording the wire on 2026-07-24 - earlier days read as x402 because the wire was not recorded, not because no MPP traffic existed. The teal Tempo lane is always MPP-wire (it's never x402-settleable) and drops out under the x402 filter.</p>
    <p id="rvzSettleNote" class="rvz-note" style="display:none;">SOR = revenue settled on-chain to the dedicated spending wallet that pays external sellers (the route-execute tiers today) - the self-funding loop. Direct = everything settled to the treasury. The split is by receiving wallet, so revenue from before a tool joined the self-funding set reads as Direct - that is what the chain says, not a gap. The wire split is not tracked within this lane, so selecting it resets the wire filter.</p>
    <div class="rvz-wrap"><svg id="rvzSvg" viewBox="0 0 940 300" width="100%" role="img" aria-label="Stacked daily revenue by chain"></svg><div class="rvz-tip" id="rvzTip"></div></div>
    <div class="rvz-legend" id="rvzLegend"></div>
    <details><summary class="ml-tap">view as table</summary><div id="rvzTable" style="overflow-x:auto"></div></details>
  </div>
  <script src="/js/revenue-chart.js"></script>`;
}

/** The next step for someone who just read our P&L.
 *
 *  /revenue is the most-visited page on the site - 1,172 views across 508
 *  sessions in 30 days, ahead of the homepage - and it ended on a link to a
 *  third-party index. A reader who has just decided we are credible had
 *  nowhere to go. This is the one honest next step, in the page's own
 *  register: the numbers above came from this rail, and here is the command
 *  that puts a line on it. No claim, no adjectives, a real price and a real
 *  route. The three doors below it are the three audiences the page actually
 *  has: someone who wants to call a tool, someone who wants to be paid, and
 *  someone who wants the finished work rather than the API.
 */
export function revenueNextStep(hashPriceUsd = null) {
  const p = Number(hashPriceUsd);
  const cost = Number.isFinite(p) && p > 0 ? `It costs $${String(p)} a call` : "It is priced in the 402 it answers";
  return `<div style="margin:var(--sp-7) 0 0;border:1px solid var(--hairline);background:var(--card);padding:var(--sp-5) var(--sp-4h);border-radius:var(--radius);">
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.01em;margin:0 0 var(--sp-1);">Put a line on this table.</h2>
    <p style="font-size:var(--fs-md);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-3h);">Every number above is a settlement through the same gate this command hits. ${cost} and needs no account: the 402 comes back with the price and the rails, your client signs, the call is served.</p>
    ${codeBlock(`<code>curl -i https://agent402.tools/api/hash?text=hello</code>`, { html: true, style: "margin:0 0 var(--sp-4)" })}
    <div style="display:flex;gap:var(--sp-2);flex-wrap:wrap;">
      <a href="/markets" style="font-family:var(--font-mono);font-size:var(--fs-sm);border:1px solid var(--ink);padding:var(--sp-2) var(--sp-3);text-decoration:none;color:var(--btn-fg);background:var(--btn-bg);">Tools an agent can call &rarr;</a>
      <a href="/sell" style="font-family:var(--font-mono);font-size:var(--fs-sm);border:1px solid var(--hairline);padding:var(--sp-2) var(--sp-3);text-decoration:none;color:var(--ink);">Get paid on these rails &rarr;</a>
      <a href="/reports" style="font-family:var(--font-mono);font-size:var(--fs-sm);border:1px solid var(--hairline);padding:var(--sp-2) var(--sp-3);text-decoration:none;color:var(--ink);">Buy a finished report &rarr;</a>
    </div>
  </div>`;
}

export function revenuePage(baseUrl, snap) {
  const canonical = baseUrl + "/revenue";
  const title = "Transactions - x402 and MPP settlements on-chain | Agent402";
  const description =
    "External payments and revenue on the Agent402 rails over x402 and MPP, with every settlement through our rails counted. Each figure links to its proof.";
  const chainKeyByLabel = { ...Object.fromEntries(Object.entries(EVM).map(([k, c]) => [c.label, k])), Solana: "solana", Stellar: "stellar", Algorand: "algorand" };
  const at0 = snap.allTime || {};
  // Past sales on a retired rail (src/rails.js RETIRED_RAILS): one "Retired
  // networks" row while folded (RETIRED_RAILS_PRESENTATION), else a row per
  // chain; no retired rail is scanned, so its row carries no status.
  const at = at0.perChain ? { ...at0, perChain: foldRetiredPerChain(at0.perChain) } : at0;
  snap = { ...snap, rails: snap.rails.filter((r) => !(r && isRetiredNetwork(chainKeyByLabel[r.rail] || r.rail))) };
  const perChainOf = (r) => at.perChain?.[chainKeyByLabel[r.rail]];
  // One row per x402 rail. Transactions (ours included) is the liveness
  // signal; external count + dollars is the revenue signal; the newest
  // external buy is the one proof link a reader actually opens. The twelve
  // cards this replaced each listed four recent transfers, a scan note and a
  // wallet-explorer link. Per-payment rows are not published at all (publicRevenueSnapshot).
  // Dollar cells: two decimals from $1, three below (sub-cent calls stay legible).
  const usdCell = (n) => { const v = Number(n || 0); return v === 0 ? "$0" : `$${v.toFixed(v >= 1 ? 2 : 3)}`; };
  const railRow = (r) => {
    const c = perChainOf(r);
    // A balance present (fresh or carried forward from the last good read)
    // means the chain is live and settling; only a rail never read is
    // unreachable. Carried-forward reads say "cached" so freshness is honest.
    const word = railStatus(r);
    const hasBalance = word !== "unreachable";
    const status = word === "unreachable" ? `<span style="color:var(--bad);">unreachable</span>` : word === "cached" ? `<span style="color:var(--ok);">live</span> <span style="color:var(--muted);">cached</span>` : `<span style="color:var(--ok);">live</span>`;
    // The newest settlement on the rail, whoever paid (owner's call 2026-10-04:
    // the column shows the latest payment through the rail, not only our own
    // canary). Read from the recent rows and our own newest settle. The link is
    // OUR wallet's explorer page, never the payment's own transaction: a tx hash
    // names its payer on chain, and the amount and date already say which
    // payment it is. Our own runs are marked "ours".
    // A row is a settle only when it is ours or a per-call-sized outside payment
    // (external). A large or plain inbound transfer (a swap, a treasury top-up)
    // is neither, so it is not a settle and is never labelled "ours".
    const candidates = [...(Array.isArray(r.recent) ? r.recent : []), r.lastInbound]
      .filter((t) => t && t.when && Number.isFinite(Date.parse(t.when)) && (t.internal === true || t.external === true));
    const latest = candidates.reduce((best, t) => (!best || Date.parse(t.when) > Date.parse(best.when) ? t : best), null);
    const ours = latest && latest.internal === true;
    const proof = latest
      ? `${r.explorer ? `<a href="${esc(r.explorer)}" rel="noopener">` : ""}${latest.usd != null ? `$${esc(String(latest.usd))}` : "settled"}${r.explorer ? "</a>" : ""} <span style="color:var(--muted);">${esc(String(latest.when).slice(0, 10))}${ours ? " · ours" : ""}</span>`
      : `<span style="color:var(--muted);">${hasBalance ? "none read yet" : "-"}</span>`;
    return `<tr>
      <td><strong>${esc(railDisplayName(r.rail))}</strong> <span style="color:var(--muted);">${esc(r.asset)}</span></td>
      <td class="num">${c ? Number(c.inboundCount).toLocaleString() : "-"}${c && !c.caughtUp ? `<span style="display:block;font-size:var(--fs-2xs);font-weight:400;color:var(--muted);">still syncing</span>` : ""}</td>
      <td class="num">${c && c.externalCount ? Number(c.externalCount).toLocaleString() : "0"}</td>
      <td class="num">${c ? esc(usdCell(c.externalUsd)) : "$0"}</td>
      <td>${proof}</td>
      <td>${status}</td>
      <td>${r.explorer ? `<a href="${esc(r.explorer)}" rel="noopener">explorer</a>` : "-"}</td>
    </tr>`;
  };
  // The figures come from the ledger, which reads each chain on its own
  // cycle; the oldest chain's read time is when every figure was current.
  // snap.asOf is only the rail scan behind the Status column.
  const synced = Object.entries(at.perChain || {}).filter(([k]) => k !== RETIRED_NETWORKS_KEY && !isRetiredNetwork(k)).map(([, c]) => c).map((c) => Number(c?.oldestSyncedAt ?? c?.syncedAt)).filter((n) => n > 0);
  const ledgerAsOf = synced.length ? new Date(minOf(synced) * 1000).toISOString() : null;
  const railsSorted = [...snap.rails].sort((a, b) => (Number(perChainOf(b)?.inboundCount) || 0) - (Number(perChainOf(a)?.inboundCount) || 0));
  // Lightning over x402 (the lnbtc accept): a rail beside the chains, labeled
  // from the sale records, since there is no chain to read. Ranked among the
  // chains by the same count.
  const ln = snap.lightning || null;
  const lnX402 = lightningWireShown(ln, "x402-lnbtc") ? (lightningWire(ln, "x402-lnbtc") || { count: 0, external: 0, externalUsd: 0 }) : null;
  const lightningRow = (e) => `<tr data-rail="lightning">
      <td><strong>Lightning</strong> <span style="color:var(--muted);">BTC</span></td>
      <td class="num">${Number(e.count || 0).toLocaleString()}</td>
      <td class="num">${Number(e.external || 0).toLocaleString()}</td>
      <td class="num">${esc(usdCell(e.externalUsd))}</td>
      <td>${Number.isFinite(Date.parse(e.lastAt || "")) ? `settled ${lightningLastCell(e)}` : `<span style="color:var(--muted);">none read yet</span>`}</td>
      <td>${ln?.offered?.["x402-lnbtc"] === true ? `<span style="color:var(--ok);">live</span>` : `<span style="color:var(--muted);">not offered</span>`}</td>
      <td>${lightningHashCell(e.ownHash)}</td>
    </tr>`;
  // Robinhood Chain's outside sales paid in CASHCAT (while it is accepted or
  // has a sale), from our sale records: sales and dollars at sale only
  // (src/revenue-sources.js publicChainAssetSplit). The chain row reads USDG
  // from the chain, so the CASHCAT line sits under it as its own figure and is
  // never part of it; no USDG line from the sale records is shown beside a row
  // read from the chain. Styled as a data row: same ink, weight and font.
  const rhSplit = Array.isArray(snap.robinhoodByAsset) && snap.robinhoodByAsset.length > 0 ? snap.robinhoodByAsset : null;
  const assetSubRow = (a) => `<tr data-asset="${esc(a.asset)}">
      <td style="padding-left:var(--sp-5);"><span aria-hidden="true">&#9492;</span> ${esc(a.asset)}</td>
      <td class="num">·</td>
      <td class="num">${Number(a.sales || 0).toLocaleString()}</td>
      <td class="num">${esc(usdCell(a.usd))}</td>
      <td>·</td>
      <td>·</td>
      <td>·</td>
    </tr>`;
  const withSplit = (r) => (rhSplit && chainKeyByLabel[r.rail] === "robinhood" ? railRow(r) + rhSplit.map(assetSubRow).join("") : railRow(r));
  const x402Rows = railsSorted.map((r) => ({ n: Number(perChainOf(r)?.inboundCount) || 0, html: withSplit(r) }));
  // The retired group's row opens to each retired network's own row (from
  // the unfolded per-chain figures), same columns; no script needed.
  const retiredRow = (key, c, { group = false, chain = false } = {}) => `<tr data-rail="${esc(key)}"${chain ? ' class="rv-retired-chain"' : ""}>
      <td${chain ? ' style="padding-left:var(--sp-5);"' : ""}>${group ? `<details id="rvRetired"><summary><strong>${esc(RETIRED_NETWORKS_LABEL)}</strong> <span style="color:var(--muted);">USDC</span></summary></details>` : `${chain ? '<span aria-hidden="true">&#9492;</span> ' : ""}<strong>${esc(key === RETIRED_NETWORKS_KEY ? RETIRED_NETWORKS_LABEL : chainDisplayName(key))}</strong> <span style="color:var(--muted);">USDC</span>`}</td>
      <td class="num">${Number(c.inboundCount || 0).toLocaleString()}</td>
      <td class="num">${Number(c.externalCount || 0).toLocaleString()}</td>
      <td class="num">${esc(usdCell(c.externalUsd))}</td>
      <td><span style="color:var(--muted);">past sales</span></td>
      <td><span style="color:var(--muted);">no longer offered</span></td>
      <td>-</td>
    </tr>`;
  // Order: every live rail ranked by transactions, Lightning among them, and
  // the retired networks always last (in a tbody of their own).
  let retiredBody = "";
  {
    const groupKey = Object.keys(at.perChain || {}).find((k) => k === RETIRED_NETWORKS_KEY);
    const own = Object.entries(at0.perChain || {}).filter(([k, c]) => isRetiredNetwork(k) && Number(c?.inboundCount) > 0)
      .sort(([, a], [, b]) => (Number(b.inboundCount) || 0) - (Number(a.inboundCount) || 0));
    const g = groupKey ? at.perChain[groupKey] : null;
    if (g && Number(g.inboundCount) > 0) retiredBody = `<tbody class="rv-retired">${retiredRow(RETIRED_NETWORKS_KEY, g, { group: own.length > 0 })}${own.map(([k, c]) => retiredRow(k, c, { chain: true })).join("")}</tbody>`;
    else if (own.length) retiredBody = `<tbody>${own.map(([k, c]) => retiredRow(k, c)).join("")}</tbody>`;
  }
  if (lnX402) {
    const at2 = x402Rows.findIndex((x) => x.n < Number(lnX402.count || 0));
    x402Rows.splice(at2 < 0 ? x402Rows.length : at2, 0, { n: Number(lnX402.count || 0), html: lightningRow(lnX402) });
  }
  const partialNotes = snap.rails.filter((r) => r.scanNote).length;

  // Hero: two numbers - external payments with their revenue (money from
  // outside wallets: the demand signal) and distinct paying wallets. The
  // throughput total (every settled transaction, ours included: the
  // rail-stability signal) stays on the page as one smaller line under them,
  // never removed (the operator, 2026-11-15: external is the headline now;
  // 2026-09-01: never REMOVE the revenue split). See railThroughput() for why
  // MPP is Tempo-only here.
  const throughput = railThroughput(snap).total;
  // What this page is measuring, said once at the top. Derived from the same
  // snapshot the rest of the page renders, plus the index totals server.js
  // hands in - never typed, or the framing sentence goes stale first. The
  // throughput total is not repeated in the band: it sits under the hero.
  const standing = standingBand({ ...(snap.standing || {}), eyebrow: "THE MARKET WE INDEX" });
  // External payments across the scanned on-chain rails PLUS Tempo MPP
  // settlements (Tempo is not a scanned chain; ledgerSummary folds it in from
  // the sales ledger). Falls back to the on-chain pair for an older snapshot.
  // Circle Gateway batched sales (present once one exists) settle off chain
  // and join the combined pair with their own label.
  const gwBatched = at.gatewayBatched && Number(at.gatewayBatched.count) > 0 ? at.gatewayBatched : null;
  const extCount = Number(at.allTimeExternalAllCount ?? at.allTimeExternalWithTempoCount ?? at.allTimeExternalCount ?? 0);
  const extUsd = Number(at.allTimeExternalAllUsd ?? at.allTimeExternalWithTempoUsd ?? at.allTimeExternalUsd ?? 0);
  const agents = Number(snap.agents?.buyers || 0);
  const big = (n, label, sub, id) => `
    <div style="min-width:0;"${id ? ` id="${id}"` : ""}>
      <div style="font-family:var(--font-mono);font-size:var(--fs-3xl);font-weight:700;color:var(--accent);line-height:1.05;">${n.toLocaleString()}</div>
      <div style="font-size:var(--fs-md);color:var(--ink);margin-top:var(--sp-1);">${label}</div>
      <div class="rv-stat-sub${/^<span>/.test(sub) ? " rv-items" : ""}">${sub}</div>
    </div>`;
  const extLabel = `external payment${extCount === 1 ? "" : "s"} · <strong>$${extUsd.toFixed(2)}</strong> revenue, all-time`;
  // Lightning sales (every wire) join the combined pair from the sale records.
  const lnSold = Number(at.lightning?.count || 0) > 0;
  // AWS Marketplace sales (outside buyers only) join the combined pair from
  // the sale records, named with their share; present only once one exists.
  const awsUsd = Number(at.awsMarketplace?.externalCount) > 0 ? Number(at.awsMarketplace.externalUsd || 0) : 0;
  const awsSold = awsUsd > 0;
  // One short line naming where the payments came from (DESIGN.md "Wrap": a
  // stat caption is one line); the AWS share and the card dollars are items of
  // the row under the pair, and how each is read is said once in the prose.
  const channels = ["x402", "MPP", ...(gwBatched ? ["Circle Gateway"] : []), ...(lnSold ? ["Lightning"] : []), ...(awsSold ? ["AWS Marketplace"] : [])];
  const extSub = channels.length === 2 ? "settled on-chain over x402 and MPP" : `via ${channels.slice(0, -1).join(", ")} and ${channels.at(-1)}`;
  // Card payments: each card charge kept (a report, a monitor invoice or a
  // credit pack), counted once (cardSales). A call paid from credits spends a
  // pack already counted here, so it is not a payment on this line.
  const card = snap.card?.allTimeCount ? `<strong style="color:var(--ink);">${Number(snap.card.allTimeCount).toLocaleString()}</strong> card payment${snap.card.allTimeCount === 1 ? "" : "s"} ($${Number(snap.card.allTimeUsd).toFixed(2)}), not on-chain` : "";
  const throughputLine = throughput ? `<strong style="color:var(--ink);">${throughput.toLocaleString()}</strong> settled transaction${throughput === 1 ? "" : "s"}, ours included` : "";
  const awsLine = awsSold ? `<strong style="color:var(--ink);">${esc(usdCell(awsUsd))}</strong> through AWS Marketplace` : "";
  // Whole items, balanced: a row that wraps breaks between items, never inside one.
  const secondary = [throughputLine, card, awsLine, at.syncing ? "ledger still backfilling" : ""].filter(Boolean).map((x) => `<span>${x}</span>`).join("");
  const hero = throughput || extCount ? `
    <div class="ml-2col rv-hero">
      ${big(extCount, extLabel, extSub, "rvExternal")}
      ${agents ? big(agents, `distinct outside wallet${agents === 1 ? " has" : "s have"} paid us on-chain`, [snap.agents?.scope?.since ? `since ${esc(snap.agents.scope.since)}` : "", snap.agents?.top5SharePct != null ? `top 5 = ${snap.agents.top5SharePct}% of their payments` : ""].filter(Boolean).map((x) => `<span>${x}</span>`).join("")) : ""}
    </div>
    ${secondary ? `<p id="rvThroughput" class="rv-items">${secondary}</p>` : ""}` : "";

  const body = `
  <div class="ml-col ml-col-1100">
    <section data-rv-live="head">
    <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-3);"><code>$ GET /api/revenue</code></div>
    <h1 class="ml-h1-display">Transactions.</h1>
    <p class="ml-measure" style="font-size:var(--fs-lg);line-height:1.5;color:var(--muted);margin:0;">Payments through our rails and card sales, each counted once.</p>
    ${hero}
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-lg);letter-spacing:-.01em;margin:var(--sp-5) 0 var(--sp-1);">How these are counted</h2>
    <p class="rv-prose">Every payment through our rails on both wires, <strong>x402</strong> and <strong>MPP</strong>, is read from the chain. Card payments come from our card processor's records: reports, monitor invoices and credit packs, each counted once and left out when refunded or disputed.${lnSold ? " Lightning payments, which no chain we read carries, are counted once each from our sale records." : ""}${awsSold ? " AWS Marketplace sales, paid on the buyer's AWS bill, are counted once each from our sale records." : ""} Revenue counts only money from others; throughput counts our own canary and volume runs too.</p>
    ${agents ? `<p class="rv-prose">The wallet count reads on-chain transfers plus Tempo MPP settlements${snap.agents?.scope?.since ? ` from ${esc(snap.agents.scope.since)}` : ""}, one wallet once across rails. It is a floor, not a lifetime total. It cannot see card or prepaid-credits buyers${gwBatched ? ", Circle Gateway batched buyers" : ""}, or a settlement whose payer is not exposed.</p>` : ""}
    <p class="rv-prose">${ledgerAsOf ? `Payments are read from the chains ${revenueLedgerCadence()}, and rail status ${revenueSnapshotCadence()}.` : `Rails are read ${revenueSnapshotCadence()}.`} <a href="/transparency#revenue-figures">How each figure is derived</a> is published, so these rails can be checked against the chain.</p>
    <p class="rv-items rv-meta" id="rvAsOf">${ledgerAsOf ? `<span>payments read ${esc(ledgerAsOf)}</span><span>rail status ${esc(snap.asOf)}</span>` : `<span>rails read ${esc(snap.asOf)}</span>`}${revenueSnapshotFreshness(snap) === "stale" ? `<span class="rv-delayed">rail status delayed</span>` : ""}<span><a href="/api/revenue">/api/revenue</a></span><span><a href="/api/revenue/mpp">/api/revenue/mpp</a></span><span><a href="/api/revenue/daily">/api/revenue/daily</a></span></p>
    </section>
    <section>
    ${revenueChartSection(snap.range)}
    </section>
    <section data-rv-live="rails">
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:var(--sp-3);flex-wrap:wrap;margin:var(--sp-7) 0 var(--sp-1);">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.01em;margin:0;">x402 rails <span style="color:var(--muted);font-weight:400;">· by chain</span></h2>
      <span style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);"><strong style="color:var(--ink);">${snap.rails.length}</strong> chains${lnX402 ? " and bitcoin over Lightning" : ""}, ranked by transactions</span>
    </div>
    <div class="rv-tablewrap"><table class="rv-table">
      <thead><tr><th>Rail</th><th class="num">Transactions</th><th class="num">External</th><th class="num">External $</th><th>Latest settle</th><th>Status</th><th>Wallet</th></tr></thead>
      <tbody>${x402Rows.map((x) => x.html).join("\n")}</tbody>${retiredBody}
    </table></div>
    <p style="font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-2) 0 0;">Transactions count every settlement, ours included, and External only money from others; Latest settle is the rail's newest payment (marked ours for our own runs), linked to our wallet on the chain's explorer.${rhSplit && snap.rails.some((r) => chainKeyByLabel[r.rail] === "robinhood") ? ` Robinhood Chain's row reads USDG from the chain; the CASHCAT line under it counts outside sales paid in CASHCAT, from our sale records in dollars at the time of sale, and is not part of that row.` : ""}${lnX402 ? " Lightning has no chain to read: its row comes from our sale records, and it shows our own newest payment hash, with no explorer to link." : ""}</p>
    ${gwBatched ? `<p style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);margin:var(--sp-2) 0 0;">Circle Gateway batched: <strong style="color:var(--ink);">${Number(gwBatched.count).toLocaleString()}</strong> transaction${Number(gwBatched.count) === 1 ? "" : "s"}, ${Number(gwBatched.externalCount).toLocaleString()} external, ${esc(usdCell(gwBatched.externalUsd))} external. Settled off chain at Circle Gateway and withdrawn on chain separately, so they are not in the chain rows above; a withdrawal is not counted again.</p>` : ""}
    ${partialNotes ? `<p style="font-size:var(--fs-sm);color:var(--muted);margin:var(--sp-2) 0 0;">${partialNotes} rail${partialNotes === 1 ? "" : "s"} read partially from public RPCs this refresh (the rail stays live; detail in <a href="/api/revenue">/api/revenue</a>).</p>` : ""}
    </section>
    <section data-rv-live="mpp">
    ${mppRailsSection(snap.mpp, { wallets: mppWallets(snap.rails) })}
    </section>
    <section data-rv-live="l402">
    ${l402Section(ln)}
    </section>
    <section data-rv-live="decide">
    ${decideSection(snap.decide)}
    </section>
    <section>
    ${revenueNextStep(snap.hashPriceUsd)}
    </section>
    <section>
    ${standing}
    <p style="font-size:var(--fs-md);color:var(--muted);margin-top:var(--sp-6);">Check us independently: <a href="https://www.x402scan.com/server/07eb3020-932a-436d-a739-557b6e47101d" rel="noopener">a public x402 explorer indexes our settlements</a>. Its totals include our own traffic, so they read higher than the external figures here; <a href="/transparency#revenue-figures">why the two differ</a>.</p>
    </section>
  </div>
  ${ledgerFooterCompact(baseUrl)}`;
  return ledgerShell({
    title, description, canonical, baseUrl, activePath: "/revenue",
    jsonLd: { "@context": "https://schema.org", "@type": "WebPage", name: title, url: canonical, description },
    extraCss: `.rv-tablewrap{overflow-x:auto;border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);}
.rv-table{border-collapse:collapse;width:100%;min-width:640px;font-family:var(--font-mono);font-size:var(--fs-sm)}
.rv-table th,.rv-table td{padding:var(--sp-2) var(--sp-3);border-bottom:1px solid var(--dash);text-align:left;white-space:nowrap;vertical-align:baseline}
.rv-table th{font-size:var(--fs-2xs);font-weight:600;color:var(--muted);letter-spacing:.04em;text-transform:uppercase}
.rv-table th.num,.rv-table td.num{text-align:right;font-variant-numeric:tabular-nums}
.rv-table tbody:last-child tr:last-child td,.rv-retired:not(:has(details[open])) tr:first-child td{border-bottom:none}
.rv-hero{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--sp-5);margin:var(--sp-5) 0 var(--sp-3)}
.rv-stat-sub{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);margin-top:var(--sp-0h)}
.rv-prose{font-size:var(--fs-md);line-height:1.6;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-2)}
.rv-items{font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);max-width:none;margin:0 0 var(--sp-1)}
.rv-meta{margin:var(--sp-2) 0 var(--sp-6)}
.rv-delayed{color:var(--warn)}
${sepRowCss(".rv-items", 8, { balance: true })}
.rv-items>span{white-space:nowrap}
/* Past sales on retired networks: one row that opens to each network's own row (no script). */
.rv-retired-chain{display:none}
.rv-retired:has(details[open]) .rv-retired-chain{display:table-row}
.rv-retired summary{cursor:pointer;list-style:none}.rv-retired summary::-webkit-details-marker{display:none}.rv-retired summary::before{content:"\\25B8";display:inline-block;width:1.2em;color:var(--muted)}.rv-retired details[open] summary::before{content:"\\25BE"}
.rv-retired summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}`,
    body,
  });
}
// RAILS import keeps this module honest if the rail set changes: a rail in
// rails.js with no read-config here is a wiring bug the test below catches.
// A gated rail's config waits in GATED_EVM (inert until it graduates or is
// offered), so it counts as covered from there.
export function railsCoveredByLiveView() {
  // Matched by the rail's fixed key: a display name ("OP Mainnet") is not the read-config's key.
  const covered = new Set([...Object.keys(EVM), ...Object.keys(GATED_EVM), "solana", "stellar", "algorand"]);
  return [...RAILS, ...GATED_RAILS].every((r) => covered.has(railKey(r)));
}

// Operator heap read (/__operator/heap.json `stores`).
registerMemoryStore("revenue-live.snapshot", () => cached, { note: "live rail scan" });
registerMemoryStore("revenue-live.lastGood", () => diskLastGood, { note: "last good rail reading" });
