// scripts/test-solana-intel-kit.js
// Offline tests for src/tools/solana-intel-kit.js. No network: globalThis.fetch
// is stubbed per case (same pattern as scripts/test-cert-transparency.js).
//
// Covers: catalog envelope, input validation (400 before any egress), output
// shapes on fixtures cut from live responses (2026-08-22), the upstream error
// mapping (429 -> 503, 5xx -> 502, 400/404 -> 422, non-JSON -> 502, transport
// deadline expiry or transport failure -> 503 naming the upstream and the
// step), and that every request goes to one of the three
// allowed hosts with the validated mint in the path.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { isHost, urlMatches } from "./lib/url-host.js";
import { SOLANA_INTEL_TOOLS, MINTS, __test, jupiterBase, jupiterHeaders, tokenIndexLookup, priceOfMint, SOL_PRICE_MAX_MINTS } from "../src/tools/solana-intel-kit.js";
import { RUGCHECK_ATTRIBUTION, JUPITER_ATTRIBUTION } from "../src/data-attribution.js";
import { TOKEN_FACTS_NOTICE } from "../src/token-claims.js";

const realFetch = globalThis.fetch;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const h = (slug) => SOLANA_INTEL_TOOLS.find((t) => t.slug === slug).handler;

const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const textRes = (text, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => text });

const ALLOWED_HOSTS = new Set(["api.rugcheck.xyz", "api.dexscreener.com", "api.jup.ag", "rpc.test.invalid"]);
let calls = [];
const stub = (handler) => {
  calls = [];
  globalThis.fetch = (url, opts) => {
    const u = String(url);
    calls.push({ url: u, opts });
    const host = new URL(u).host;
    if (!ALLOWED_HOSTS.has(host)) return Promise.reject(new Error("unexpected host " + host));
    if (!opts?.signal) return Promise.reject(new Error("no abort signal"));
    if (!opts?.headers?.["User-Agent"]) return Promise.reject(new Error("no UA"));
    return handler(u, opts);
  };
};
const restore = () => { globalThis.fetch = realFetch; };

async function throws(promise, status, label) {
  try { await promise; ok(false, `${label}: expected ${status}, resolved`); }
  catch (e) { ok(e.statusCode === status, `${label}: ${status} (got ${e.statusCode} "${e.message}")`); }
}

// ----------------------------------------------------------------------------
// Fixtures (trimmed from live responses)
// ----------------------------------------------------------------------------
const JUP = MINTS.JUP, SOL = MINTS.SOL, USDC = MINTS.USDC;
const PUMP = "918p2GRyDLkhsRvtAHaKZg8yrP5kXSe6CYustqTcpump";

const RC_SUMMARY = {
  tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", tokenType: "", score: 3550201, score_normalised: 97, lpLockedPct: 8.981953660097156,
  risks: [
    { name: "LP Vault unlocked", value: "15033 Hours ago", description: "LP Pool tokens in the vault are able to be reclaimed.", score: 1513300, level: "danger" },
    { name: "Mutable metadata", value: "", description: "Token metadata can be changed", score: 100, level: "warn" },
  ],
};
const RC_SUMMARY_CLEAN = { tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", tokenType: "", risks: [], score: 1, score_normalised: 1, lpLockedPct: 99.9995 };

const RC_REPORT = {
  mint: JUP, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", creator: null, creatorBalance: 0,
  token: { mintAuthority: null, supply: 6862431164927844, decimals: 6, isInitialized: true, freezeAuthority: "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar" },
  tokenMeta: { name: "Jupiter", symbol: "JUP", uri: "https://static.jup.ag/jup/metadata.json", mutable: true, updateAuthority: "61aq585V8cR2sZBeawJFt2NPqmN7zDi1sws4KLs5xHXV" },
  topHolders: [
    { address: "A1", owner: "O1", amount: 1, decimals: 6, pct: 30, uiAmount: 1700000000.1, insider: false },
    { address: "A2", owner: "POOL", amount: 1, decimals: 6, pct: 20, uiAmount: 1, insider: false },
    { address: "A3", owner: "O3", amount: 1, decimals: 6, pct: 10, uiAmount: 1, insider: true },
    ...Array.from({ length: 17 }, (_, k) => ({ address: `A${k + 4}`, owner: `O${k + 4}`, amount: 1, decimals: 6, pct: 1, uiAmount: 1, insider: false })),
  ],
  knownAccounts: { POOL: { name: "Meteora DLMM Pool", type: "AMM" }, X: { name: "Raydium Locker", type: "LOCKER" } },
  risks: RC_SUMMARY.risks, score: 3550201, score_normalised: 97, rugged: false, tokenType: "",
  fileMeta: { name: "Jupiter", symbol: "JUP", image: "" },
  lockers: { L1: { programID: "P", tokenAccount: "T", owner: "OWN", uri: "", unlockDate: 1800000000, usdcLocked: 114.8, type: "raydium_locker" } },
  markets: [
    { pubkey: "M-small", marketType: "orca", mintA: JUP, mintB: SOL, lp: { lpLockedPct: 0, lpLockedUSD: 0, baseUSD: 10, quoteUSD: 5, holders: 2 } },
    { pubkey: "M-big", marketType: "meteoraDlmm", mintA: JUP, mintB: SOL, lp: { lpLockedPct: 50, lpLockedUSD: 600000, baseUSD: 725085.97, quoteUSD: 535643.17, holders: 0 } },
    { pubkey: "M-mid", marketType: "raydium", mintA: JUP, mintB: USDC, lp: { lpLockedPct: 100, lpLockedUSD: 1000, baseUSD: 500, quoteUSD: 500, holders: 1 } },
  ],
  totalMarketLiquidity: 3585833.6551489453, totalStableLiquidity: 900000, totalLPProviders: 173, totalHolders: 2873512, price: 0.20272365573711018,
  transferFee: { pct: 0, maxAmount: 0, authority: "11111111111111111111111111111111" },
  verification: { mint: JUP, jup_verified: true, jup_strict: true, validated: false, links: [] },
  graphInsidersDetected: 0, detectedAt: "2024-05-29T00:40:51.715431226Z", launchpad: { name: "Pump.Fun", platform: "pump_fun" },
};

const DS_PAIR = (over = {}) => ({
  chainId: "solana", dexId: "meteora", url: "https://dexscreener.com/solana/eoft", pairAddress: "EoFt", labels: ["DLMM"],
  baseToken: { address: JUP, name: "Jupiter", symbol: "JUP" }, quoteToken: { address: "METv", name: "Meteora", symbol: "MET" },
  priceNative: "0.9139", priceUsd: "992.83",
  txns: { m5: { buys: 2, sells: 5 }, h1: { buys: 23, sells: 43 }, h6: { buys: 346, sells: 338 }, h24: { buys: 1180, sells: 1249 } },
  volume: { h24: 149471020.95, h6: 37797815.88, h1: 1424742.93, m5: 257492.32 },
  priceChange: { m5: 0.1, h1: -0.4, h6: -0.01, h24: -6.39 },
  liquidity: { usd: 71508214.54, base: 10384, quote: 56337 }, fdv: 6949791664855, marketCap: 3296507768964,
  pairCreatedAt: Date.now() - 36 * 3_600_000,
  info: { imageUrl: "https://cdn/x.png", websites: [{ url: "https://jup.ag" }], socials: [] },
  ...over,
});

const DS_BOOSTS = [
  { url: "https://dexscreener.com/solana/918p", chainId: "solana", tokenAddress: PUMP, description: "The cats have arrived", links: [{ url: "https://catszn.world" }, { type: "twitter", url: "https://x.com/c" }], totalAmount: 500 },
  { url: "https://dexscreener.com/bsc/0xabc", chainId: "bsc", tokenAddress: "0xabc", totalAmount: 9000 },
  { url: "https://dexscreener.com/solana/xyz", chainId: "solana", tokenAddress: "XyZ", totalAmount: 100 },
];
const DS_PROFILES = [
  { url: "https://dexscreener.com/solana/airg", chainId: "solana", tokenAddress: "AiRG", description: "", links: [{ type: "twitter", url: "https://x.com/a" }], cto: true },
  { url: "https://dexscreener.com/ethereum/0x1", chainId: "ethereum", tokenAddress: "0x1" },
];

// The pair index's answer for a batch of mints: each pair names its base and
// quote token, a USD price for the base, the base's price in the quote token,
// liquidity and the 24h change (shapes as read live 2026-11-23).
const PRICE_PAIR = (pairAddress, base, quote, priceUsd, priceNative, liq, h24, chainId = "solana") => ({
  chainId, pairAddress, baseToken: { address: base }, quoteToken: { address: quote },
  priceUsd: String(priceUsd), priceNative: String(priceNative), liquidity: { usd: liq }, priceChange: { h24 },
});
const DS_PRICES = [
  PRICE_PAIR("sol-deep", SOL, USDC, 93.7085, 93.7, 48_000_000, 3.93),
  PRICE_PAIR("sol-thin", SOL, USDC, 95, 95, 1_000, 9),
  PRICE_PAIR("jup-sol", JUP, SOL, 0.2035, 0.00217, 3_000_000, -2.4),
  // USDC appears only as a quote token: its price is the base's USD price over its price in USDC.
  PRICE_PAIR("sol-deep-dup", SOL, USDC, 93.7085, 93.7, 48_000_000, 3.93, "bsc"),
];
// One RPC answer for the mint accounts: each parsed mint carries its decimals.
const RPC_MINTS = (decimals, slot = 440919037) => ({ jsonrpc: "2.0", id: 1, result: { context: { slot }, value: decimals.map((d) => (d == null ? null : { data: { parsed: { info: { decimals: d } } } })) } });

const JUP_TOKEN = {
  id: JUP, name: "Jupiter", symbol: "JUP", decimals: 6, dev: "JUPh", circSupply: 3320312968.08, totalSupply: 6862431164.927844, tokenProgram: "Tokenkeg",
  mintAuthority: null, freezeAuthority: null, holderCount: 835540, fdv: 1395785031.7767274, mcap: 675335464.9800633, usdPrice: 0.20339512313219738, liquidity: 3092754.4836603072,
  firstPool: { id: "2psp", createdAt: "2024-01-29T17:33:29Z" },
  audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 15.283979984372376, devMints: 1 },
  organicScore: 99.31366867390821, organicScoreLabel: "high", isVerified: true, tags: ["strict", "verified", "defi"], createdAt: "2025-07-25T13:18:02Z", updatedAt: "2026-08-22T12:11:21Z",
  stats24h: { priceChange: -2.4, holderChange: 0.1, liquidityChange: -1.2, buyVolume: 26393315.63, sellVolume: 25232958.32, numBuys: 1696, numSells: 1735, numTraders: 1191, numNetBuyers: 668 },
};
// USDC shape: audit block lacks the *Disabled flags, top-level authorities present (live 2026-08-22).
const JUP_TOKEN_USDC = { ...JUP_TOKEN, id: USDC, name: "USD Coin", symbol: "USDC", mintAuthority: "BJE5", freezeAuthority: "7dGb", audit: { topHoldersPercentage: 20 } };
const JUP_TOKEN_OTHER = { ...JUP_TOKEN, id: "9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D", name: "Jupiter Lend USDC", symbol: "jlUSDC" };

try {
  // --------------------------------------------------------------------------
  // Catalog envelope
  // --------------------------------------------------------------------------
  ok(SOLANA_INTEL_TOOLS.length === 7, `7 tools exported (got ${SOLANA_INTEL_TOOLS.length})`);
  ok(!SOLANA_INTEL_TOOLS.some((t) => t.slug === "sol-swap-quote" || t.slug === "sol-token-lookup"), "the swap quote and the token lookup are retired (src/retired-tools.js), not served");
  const slugs = new Set();
  for (const t of SOLANA_INTEL_TOOLS) {
    ok(typeof t.slug === "string" && t.slug.startsWith("sol-") && !slugs.has(t.slug), `${t.slug}: unique sol- slug`);
    slugs.add(t.slug);
    ok(t.route === `POST /api/${t.slug}`, `${t.slug}: route POST /api/${t.slug}`);
    ok(t.category === "crypto", `${t.slug}: category crypto`);
    const usd = Number(String(t.price).replace("$", ""));
    ok(usd >= 0.001 && usd <= 0.01, `${t.slug}: price ${t.price} within $0.001-$0.01`);
    ok(typeof t.handler === "function", `${t.slug}: has handler`);
    ok(t.discovery && t.discovery.input && t.discovery.inputSchema && t.discovery.output?.example, `${t.slug}: discovery envelope (input, inputSchema, output.example)`);
    ok(!/\u2014|\u2013/.test(t.description + t.name), `${t.slug}: no em/en dashes in copy`);
    ok(Array.isArray(t.tags) && t.tags.includes("solana"), `${t.slug}: tagged solana`);
  }

  // --------------------------------------------------------------------------
  // Pure helpers
  // --------------------------------------------------------------------------
  ok(__test.BASE58_RE.test(JUP) && __test.BASE58_RE.test(SOL) && __test.BASE58_RE.test(USDC), "BASE58_RE accepts SOL/USDC/JUP mints");
  ok(!__test.BASE58_RE.test("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), "BASE58_RE rejects an EVM address");
  ok(!__test.BASE58_RE.test("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvC0"), "BASE58_RE rejects the digit 0");
  ok(__test.takeMint("  " + JUP + " ") === JUP, "takeMint trims whitespace");
  ok(__test.authorityState(null).revoked && __test.authorityState("11111111111111111111111111111111").revoked && !__test.authorityState("7dGb").revoked, "authorityState: null/system program = revoked, pubkey = live");
  ok(__test.takeLimit(undefined, 10, 30) === 10 && __test.takeLimit("7", 10, 30) === 7, "takeLimit default + parse");

  // --------------------------------------------------------------------------
  // Validation (400) - must fire BEFORE any egress
  // --------------------------------------------------------------------------
  stub(() => { throw new Error("egress during validation"); });
  await throws(h("sol-token-safety")({}), 400, "safety: missing mint");
  await throws(h("sol-token-safety")({ mint: "0xabc" }), 400, "safety: EVM address");
  await throws(h("sol-token-report")({ mint: JUP, marketLimit: 99 }), 400, "report: marketLimit over 25");
  await throws(h("sol-token-report")({ mint: JUP, holderLimit: 0 }), 400, "report: holderLimit 0");
  await throws(h("sol-token-holders")({ mint: "short" }), 400, "holders: short mint");
  await throws(h("sol-token-pairs")({ mint: JUP, limit: 31 }), 400, "pairs: limit over 30");
  await throws(h("sol-token-search")({}), 400, "search: missing query");
  await throws(h("sol-token-search")({ query: "x".repeat(81) }), 400, "search: query over 80 chars");
  await throws(h("sol-trending")({ list: "hot" }), 400, "trending: bad list");
  await throws(h("sol-trending")({ limit: "abc" }), 400, "trending: non-numeric limit");
  await throws(h("sol-price")({}), 400, "price: missing mints");
  await throws(h("sol-price")({ mints: [] }), 400, "price: empty mints");
  await throws(h("sol-price")({ mints: Array.from({ length: SOL_PRICE_MAX_MINTS + 1 }, () => JUP) }), 400, `price: ${SOL_PRICE_MAX_MINTS + 1} mints`);
  await throws(h("sol-price")({ mints: [JUP, "bad"] }), 400, "price: one bad mint fails the batch");
  await throws(tokenIndexLookup(""), 400, "token index lookup: empty query");
  ok(calls.length === 0, "no egress happened during validation failures");

  // --------------------------------------------------------------------------
  // sol-token-safety
  // --------------------------------------------------------------------------
  stub((url) => {
    if (isHost(url, "api.rugcheck.xyz")) return Promise.resolve(jsonRes(RC_SUMMARY));
    if (urlMatches(url, "api.jup.ag", "/tokens/v2/search")) return Promise.resolve(jsonRes([JUP_TOKEN_OTHER, JUP_TOKEN]));
    return Promise.reject(new Error("unexpected url " + url));
  });
  let r = await h("sol-token-safety")({ mint: JUP });
  ok(calls.length === 2 && calls.some((c) => c.url === `https://api.rugcheck.xyz/v1/tokens/${JUP}/report/summary`), "safety: RugCheck summary URL carries the mint");
  ok(calls.some((c) => c.url.includes(`/tokens/v2/search?query=${JUP}`)), "safety: Jupiter search URL carries the mint");
  ok(r.lpLockedPct === 8.98, "safety: lpLockedPct");
  // The source's own score, risk levels and verdict words never reach the
  // answer (owner decision 2026-11-24): only facts computed here.
  ok(!["score", "scoreNormalised", "risks", "riskCounts", "riskLevel", "rugged", "verdict"].some((k) => k in r) && !/danger|"warn"|"good"/i.test(JSON.stringify(r)), "safety: no score, risk level, risk label or verdict word is passed through");
  ok(r.flags.map((f) => f.id).join() === "lp-locked-under-50" && r.flags[0].value === 8.98 && r.unknown.length === 0, `safety: the named facts found, with values (${JSON.stringify(r.flags)})`);
  ok(r.notice === TOKEN_FACTS_NOTICE, "safety: the fixed notice rides the answer");
  ok(r.token.symbol === "JUP" && r.token.holderCount === 835540, "safety: Jupiter exact-mint match picked (not the first row)");
  ok(!["isVerified", "organicScore", "organicScoreLabel"].some((k) => k in r.token), "safety: the aggregator's own verified flag and organic score are not passed through");
  ok(r.authorities.mintAuthorityDisabled === true && r.authorities.freezeAuthorityDisabled === true, "safety: authorities from Jupiter audit");
  ok(r.holders.topHoldersPct === 15.28 && r.holders.devMints === 1, "safety: holder facts");
  ok(Array.isArray(r.source) && r.source.includes("rugcheck") && typeof r.fetchedAt === "string", "safety: source + fetchedAt");
  ok(r.credit === `${RUGCHECK_ATTRIBUTION} ${JUPITER_ATTRIBUTION}`, "safety: the answer credits both sources it reads, each in its required words");

  ok(r.fullReport === null && !calls.some((c) => c.url.endsWith("/report")), "safety: summary + Jupiter carried every field, so the full report is never read");

  // Jupiter does not index the mint: the full report fills token and
  // authorities (and only those), and says so.
  stub((url) => url.endsWith("/report/summary") ? Promise.resolve(jsonRes(RC_SUMMARY_CLEAN)) : url.endsWith(`/tokens/${PUMP}/report`) ? Promise.resolve(jsonRes({ ...RC_REPORT, mint: PUMP })) : Promise.resolve(jsonRes([])));
  r = await h("sol-token-safety")({ mint: PUMP });
  ok(calls.length === 3 && calls.filter((c) => c.url.endsWith(`/tokens/${PUMP}/report`)).length === 1, `safety: a Jupiter miss reads the full report once (${calls.length} reads)`);
  ok(!("riskLevel" in r) && !("scoreNormalised" in r) && r.flags.some((f) => f.id === "freeze-authority-live" && f.value === "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar"), "safety: a live freeze authority from the report is a flag with its address; no score");
  ok(r.token?.symbol === "JUP" && r.token.decimals === 6 && r.token.holderCount === 2873512 && !("isVerified" in r.token) && !("organicScore" in r.token) && r.token.launchpad === "Pump.Fun", "safety: token block from the report; no outside verified flag or score");
  ok(r.authorities?.mintAuthorityDisabled === true && r.authorities.freezeAuthorityDisabled === false && r.authorities.freezeAuthority === "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar", "safety: authorities from the report (a live freeze authority reads live, with its address)");
  ok(r.holders === null, "safety: holders stays null without Jupiter (no measure is substituted)");
  ok(r.fullReport?.read === true && r.fullReport.needed.join(",") === "token,authorities" && r.fullReport.filled.join(",") === "token,authorities" && r.source.includes("rugcheck-report"), `safety: fullReport names what it filled (${JSON.stringify(r.fullReport)})`);

  // The report read failing is not the buyer's loss: the fields stay null,
  // the answer still lands, and fullReport says why.
  stub((url) => url.endsWith("/report/summary") ? Promise.resolve(jsonRes(RC_SUMMARY_CLEAN)) : url.endsWith("/report") ? Promise.resolve(textRes("x", 500)) : Promise.resolve(jsonRes([])));
  r = await h("sol-token-safety")({ mint: PUMP });
  ok(r.token === null && r.authorities === null && r.unknown.some((u) => u.field === "mintAuthorityDisabled" && /full report/.test(u.reason)) && r.fullReport?.read === false && r.fullReport.why === "upstream-error" && !r.source.includes("rugcheck-report"), `safety: a failed report read leaves null blocks and names why (${JSON.stringify(r.fullReport)})`);

  // A summary with no score no longer reads the full report: no published
  // field needs it while Jupiter indexes the mint.
  stub((url) => url.endsWith("/report/summary") ? Promise.resolve(jsonRes({ tokenProgram: "T", risks: [], lpLockedPct: 5 })) : url.endsWith("/report") ? Promise.resolve(jsonRes(RC_REPORT)) : Promise.resolve(jsonRes([JUP_TOKEN_OTHER, JUP_TOKEN])));
  r = await h("sol-token-safety")({ mint: JUP });
  ok(r.lpLockedPct === 5 && r.token.symbol === "JUP" && r.fullReport === null && !calls.some((c) => c.url.endsWith("/report")), `safety: a scoreless summary needs no report read (${JSON.stringify(r.fullReport)})`);

  // Concurrent reads of one mint's full report share one request.
  stub((url) => url.endsWith(`/tokens/${JUP}/report`) ? new Promise((res) => setTimeout(() => res(jsonRes(RC_REPORT)), 20)) : Promise.reject(new Error("bad url " + url)));
  await Promise.all([h("sol-token-report")({ mint: JUP }), h("sol-token-holders")({ mint: JUP, limit: 5 })]);
  ok(calls.length === 1 && __test.reportReadsInflight() === 0, `report + holders in parallel for one mint spend one report read (${calls.length})`);

  stub((url) => url.includes("rugcheck") ? Promise.resolve(jsonRes(RC_SUMMARY_CLEAN)) : Promise.resolve(jsonRes([JUP_TOKEN_USDC])));
  r = await h("sol-token-safety")({ mint: USDC });
  ok(r.authorities.mintAuthorityDisabled === false && r.authorities.freezeAuthorityDisabled === false && r.authorities.mintAuthority === "BJE5", "safety: live authorities derived when audit flags are absent");

  // --------------------------------------------------------------------------
  // sol-token-report
  // --------------------------------------------------------------------------
  stub((url) => url === `https://api.rugcheck.xyz/v1/tokens/${JUP}/report` ? Promise.resolve(jsonRes(RC_REPORT)) : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-report")({ mint: JUP, marketLimit: 2, holderLimit: 3 });
  ok(calls.length === 1, "report: exactly one upstream request");
  ok(r.token.symbol === "JUP" && r.token.decimals === 6 && r.token.supply === 6862431164.93 && r.token.metadataMutable === true, "report: token block (supply scaled by decimals)");
  ok(r.authorities.mint.revoked === true && r.authorities.freeze.revoked === false && r.authorities.freeze.address === "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar", "report: authority state");
  ok(r.holders.rows.length === 3 && r.holders.rows[1].label?.type === "AMM" && r.holders.rows[2].insider === true, "report: holders cut to limit, pool label + insider flag");
  ok(r.holders.concentration.top1Pct === 30 && r.holders.concentration.top20Pct === 77 && r.holders.concentration.top10PctExcludingPools === 48, "report: concentration over all 20 (top1 30, top20 77, top10 ex-pools 48)");
  ok(r.holders.concentration.insiderHolders === 1 && r.holders.concentration.labeledPoolOrLockerAccounts === 1, "report: insider + labelled counts");
  ok(r.markets.total === 3 && r.markets.rows.length === 2 && r.markets.rows[0].pool === "M-big" && r.markets.rows[1].pool === "M-mid", "report: markets sorted by liquidity, cut to limit");
  ok(r.markets.rows[0].liquidityUsd === 1260729.14 && r.markets.rows[0].lpLockedPct === 50, "report: market liquidity + LP lock");
  ok(r.lockers.total === 1 && r.lockers.rows[0].type === "raydium_locker" && r.lockers.rows[0].unlockDate === "2027-01-15T08:00:00.000Z", "report: lockers shaped");
  ok(r.launchpad === "Pump.Fun" && r.totalHolders === 2873512 && !("verification" in r) && r.transferFee.pct === 0, "report: launchpad/holders/transferFee; the source's own verification is not passed on");
  ok(!("knownAccounts" in r) && JSON.stringify(r).length < 4000, "report: compact (no knownAccounts echo)");
  ok(r.source === "rugcheck" && typeof r.fetchedAt === "string", "report: source + fetchedAt");
  ok(!["score", "scoreNormalised", "risks", "riskCounts", "riskLevel", "rugged", "verdict"].some((k) => k in r) && !/"danger"|"warn"|LP Vault unlocked/.test(JSON.stringify(r)), "report: no score, risk level, risk label, rugged flag or verdict word is passed through");
  ok(r.flags.map((f) => f.id).join() === "freeze-authority-live,metadata-mutable,top-holders-50-or-more" && r.flags[2].value === r.holders.concentration.top10Pct && r.notice === TOKEN_FACTS_NOTICE, `report: named facts computed from the report's fields, with the notice (${r.flags.map((f) => f.id)})`);
  ok(r.credit === RUGCHECK_ATTRIBUTION, "report: the answer credits RugCheck by name and link");

  // --------------------------------------------------------------------------
  // sol-token-holders
  // --------------------------------------------------------------------------
  stub(() => Promise.resolve(jsonRes(RC_REPORT)));
  r = await h("sol-token-holders")({ mint: JUP, limit: 2 });
  ok(r.holders.length === 2 && r.holders[0].pct === 30 && r.holders[0].owner === "O1", "holders: rows cut to limit");
  ok(r.concentration.top5Pct === 62 && r.concentration.top10Pct === 67, "holders: top5 62 / top10 67 over all holders");
  ok(r.supply === 6862431164.93 && r.totalHolders === 2873512 && r.symbol === "JUP", "holders: supply/totalHolders/symbol");
  r = await h("sol-token-holders")({ mint: JUP });
  ok(r.holders.length === 20, "holders: default limit 20");
  ok(r.holdersSource === "rugcheck" && r.insiderFlagAvailable === true, "holders: RugCheck path names itself and offers the insider flag");

  // RugCheck stopped populating topHolders for EVERY mint before 2026-09-19
  // (measured: 5 of 5 majors, 200 with an empty array while totalHolders stayed
  // populated). The field is still DECLARED, so nothing threw and the tool sold
  // an empty table with a null concentration at $0.005 - the hollow-200 shape.
  // The RPC fallback restores it. CI holds no SOLANA_RPC_URL, so the live path
  // is unreachable there and this is the only place the logic is pinned.
  const RC_NO_HOLDERS = { ...RC_REPORT, topHolders: [] };
  const RPC = "https://rpc.test.invalid/k";
  const rpcStub = (largest, owners) => (url, opts) => {
    if (new URL(String(url)).host !== "rpc.test.invalid") return Promise.resolve(jsonRes(RC_NO_HOLDERS));
    const body = JSON.parse(opts.body);
    if (body.method === "getTokenLargestAccounts") return Promise.resolve(jsonRes({ result: { value: largest } }));
    if (body.method === "getMultipleAccounts") return Promise.resolve(jsonRes({ result: { value: owners } }));
    return Promise.resolve(jsonRes({ error: { message: "unexpected method" } }));
  };
  // 30% and 10% of the fixture's own raw supply (6862431164927844), so the
  // assertion below is about the pct DENOMINATOR, not about round numbers.
  const LARGEST = [
    { address: "TA1", amount: "2058729349478353", uiAmount: 2058729349.478 },
    { address: "TA2", amount: "686243116492784", uiAmount: 686243116.493 },
  ];
  const OWNERS = [
    { data: { parsed: { info: { owner: "W1" } } } },
    { data: { parsed: { info: { owner: "W2" } } } },
  ];
  const prevRpc = process.env.SOLANA_RPC_URL;
  process.env.SOLANA_RPC_URL = RPC;
  stub(rpcStub(LARGEST, OWNERS));
  r = await h("sol-token-holders")({ mint: JUP, limit: 10 });
  ok(r.holders.length === 2, "holders: RPC fallback fills the table RugCheck emptied");
  ok(r.holders[0].tokenAccount === "TA1" && r.holders[0].owner === "W1", "holders: RPC rows carry the owner wallet, not just the token account");
  // pct is a share of the mint's own raw supply, the figure RugCheck published,
  // never a share of the top 20 (which would read 75% for a 3-of-4 holder).
  ok(r.holders[0].pct === 30 && r.holders[1].pct === 10, "holders: RPC pct is measured against total supply");
  ok(r.concentration && r.concentration.top1Pct === 30, "holders: concentration is computed on the fallback rows");
  ok(r.holdersSource === "solana-rpc" && r.source === "rugcheck+rpc", "holders: the fallback names its own source");
  ok(r.credit === RUGCHECK_ATTRIBUTION, "holders: the answer credits RugCheck (its holder count) on the fallback path too");
  // The insider flag only exists on the RugCheck path. Saying so is the
  // difference between "no insiders" and "we did not measure insiders".
  ok(r.insiderFlagAvailable === false && r.holders.every((x) => x.insider === false), "holders: insider flag declared unavailable on the RPC path");
  ok(!r.note, "holders: a filled table carries no empty-data note");
  // sol-token-report shares the block and had the same hollow shape.
  stub(rpcStub(LARGEST, OWNERS));
  r = await h("sol-token-report")({ mint: JUP });
  ok((r.holders?.rows || []).length === 2 && r.holders.concentration.top1Pct === 30, "report: the same fallback fills its holders block");
  // An RPC that answers nothing degrades to the honest empty, never a crash and
  // never an invented table.
  stub(rpcStub([], []));
  r = await h("sol-token-holders")({ mint: JUP });
  ok(r.holders.length === 0 && r.concentration === null && r.holdersSource === null, "holders: a silent RPC leaves an honest empty");
  ok(/no top-holder table/i.test(String(r.note)), "holders: the empty case says why, naming both sources");
  // With no RPC configured at all the fallback is skipped, not attempted.
  process.env.SOLANA_RPC_URL = "";
  stub(() => Promise.resolve(jsonRes(RC_NO_HOLDERS)));
  r = await h("sol-token-holders")({ mint: JUP });
  ok(r.holders.length === 0 && calls.every((c) => new URL(c.url).host === "api.rugcheck.xyz"), "holders: no RPC configured means no RPC call");
  if (prevRpc === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpc;

  // --------------------------------------------------------------------------
  // sol-token-pairs
  // --------------------------------------------------------------------------
  stub((url) => url === `https://api.dexscreener.com/token-pairs/v1/solana/${JUP}`
    ? Promise.resolve(jsonRes([DS_PAIR({ pairAddress: "small", liquidity: { usd: 100 } }), DS_PAIR(), DS_PAIR({ chainId: "ethereum", pairAddress: "eth" })]))
    : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-pairs")({ mint: JUP, limit: 5 });
  ok(r.totalPairs === 2 && r.pairs[0].pairAddress === "EoFt" && r.pairs[1].pairAddress === "small", "pairs: solana-only, sorted by liquidity");
  const p0 = r.pairs[0];
  ok(p0.priceUsd === 992.83 && p0.priceNative === 0.9139 && p0.liquidityUsd === 71508214.54 && p0.volume.h24 === 149471020.95, "pairs: numeric strings parsed");
  ok(p0.txns24h.buys === 1180 && p0.txns1h.sells === 43 && p0.priceChangePct.h24 === -6.39, "pairs: txns + price change");
  ok(p0.ageHours > 35 && p0.ageHours < 37 && typeof p0.pairCreatedAt === "string", "pairs: age in hours from pairCreatedAt");
  ok(p0.hasProfile === true && p0.labels[0] === "DLMM" && p0.quote.symbol === "MET", "pairs: profile flag, labels, quote");
  ok(r.totals.liquidityUsd === 71508314.54 && r.totals.txns24h === 4858, "pairs: totals summed across solana pairs");
  // Computed signals: bands, buy share, turnover and flags per pair; where the
  // token's liquidity sits across pairs.
  ok(p0.signals.liquidityBand === "deep" && p0.signals.age === "young" && p0.signals.buyShare24h === 0.49 && p0.signals.turnover24h === 2.09 && p0.signals.flags.length === 0, `pairs: the deep pair reads deep, young, balanced, no flags (${JSON.stringify(p0.signals)})`);
  ok(r.pairs[1].signals.liquidityBand === "dust" && r.pairs[1].signals.flags.includes("dust-liquidity") && r.pairs[1].signals.flags.includes("high-turnover"), `pairs: a $100 pool with that volume reads dust and high turnover (${JSON.stringify(r.pairs[1].signals)})`);
  ok(r.analysis.dexCount === 1 && r.analysis.topPairSharePct === 100 && r.analysis.concentration === 1 && r.analysis.deepPairs === 1 && r.analysis.flaggedPairs["dust-liquidity"] === 1, `pairs: analysis names where the liquidity sits (${JSON.stringify(r.analysis)})`);
  {
    const { pairSignals, PAIR_SIGNAL_FLAGS } = __test;
    const sig = (over) => pairSignals({ liquidityUsd: 50_000, volume: { h24: 1000 }, txns24h: { buys: 95, sells: 5 }, ageHours: 2, hasProfile: false, ...over });
    const a = sig({});
    ok(a.liquidityBand === "thin" && a.age === "new" && a.buyShare24h === 0.95 && ["thin-liquidity", "new-pair", "no-profile", "one-sided-flow"].every((f) => a.flags.includes(f)), `signals: a thin new pool with one-sided flow and no profile carries each flag (${a.flags.join(",")})`);
    ok(sig({ txns24h: { buys: 9, sells: 1 } }).flags.includes("one-sided-flow") === false, "signals: one-sided flow needs at least 50 trades");
    ok(sig({ liquidityUsd: null, volume: { h24: null }, txns24h: { buys: null, sells: null }, ageHours: null }).liquidityBand === null, "signals: unknown figures read null, never a band");
    ok(a.flags.every((f) => PAIR_SIGNAL_FLAGS.includes(f)), "signals: every flag is a listed one");
  }

  // --------------------------------------------------------------------------
  // sol-token-search
  // --------------------------------------------------------------------------
  stub((url) => ((u) => u.host === "api.dexscreener.com" && u.pathname === "/latest/dex/search" && u.searchParams.get("q") === "JUP token")(new URL(url))
    ? Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: [DS_PAIR({ pairAddress: "first", liquidity: { usd: 1 }, info: undefined }), DS_PAIR({ chainId: "robinhood", pairAddress: "rh" }), DS_PAIR({ pairAddress: "second" })] }))
    : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-search")({ query: "JUP token", limit: 10 });
  ok(r.totalSolanaPairs === 2 && r.pairs[0].pairAddress === "first" && r.pairs[1].pairAddress === "second", "search: solana-only, upstream relevance order kept (not re-sorted by liquidity)");
  ok(r.pairs[0].hasProfile === false && r.pairs[1].hasProfile === true, "search: hasProfile distinguishes bare pairs");
  ok(r.pairs.every((x) => x.signals && Array.isArray(x.signals.flags)) && r.analysis && r.analysis.tickerMints === 0, `search: rows carry signals; a query that is not a ticker names no ticker mint (${JSON.stringify(r.analysis)})`);
  ok(r.query === "JUP token" && r.source === "dexscreener", "search: echoes query + source");
  // Two mints answer to one ticker: the thinner one's rows are marked.
  stub((url) => ((u) => u.host === "api.dexscreener.com" && u.pathname === "/latest/dex/search" && u.searchParams.get("q") === "JUP")(new URL(url))
    ? Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: [DS_PAIR({ pairAddress: "fake", baseToken: { address: "FakeJup111", name: "Jupiter", symbol: "JUP" }, liquidity: { usd: 5000 } }), DS_PAIR({ pairAddress: "real" })] }))
    : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-search")({ query: "JUP" });
  ok(r.analysis.tickerMints === 2 && r.analysis.deepestTickerMint === JUP && r.pairs[0].signals.tickerShadow === true && r.pairs[1].signals.tickerShadow === false, `search: a copied ticker on a thinner pool is a tickerShadow (${JSON.stringify(r.analysis)})`);
  stub(() => Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: [] })));
  r = await h("sol-token-search")({ query: "zzzz" });
  ok(r.totalSolanaPairs === 0 && r.pairs.length === 0, "search: no match -> empty list, not an error");
  ok(r.fallback.ran === true && r.fallback.status === "nothing-found" && r.complete === true, "search: an empty fallback that answered is a complete empty answer");

  // A matching Solana row in the search: no fallback read at all.
  stub((url) => ((u) => u.host === "api.dexscreener.com" && u.pathname === "/latest/dex/search" && u.searchParams.get("q") === "JUP")(new URL(url))
    ? Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: [DS_PAIR({ pairAddress: "a" }), DS_PAIR({ pairAddress: "b" }), DS_PAIR({ pairAddress: "c" })] }))
    : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-search")({ query: "JUP", limit: 2 });
  ok(calls.length === 1 && r.fallback.ran === false && r.fallback.status === "not-needed", `search: Solana hits -> one read, no fallback (${calls.length} call(s))`);
  ok(!("credit" in r), "search: an answer the token index did not feed carries no credit for it");
  ok(r.returned === 2 && r.matched === 3 && r.complete === false && r.truncated === true && r.totalSolanaPairs === 3, "search: partial fields count the limit cut");
  ok(/relevance order/.test(r.note), "search: relevance-order note when no fallback ran");

  // The ticker is busy on other chains: the search holds no Solana pair, so the
  // mints come from the token index (in its own search order; its verified
  // flag neither ranks nor is passed through) and pairs are read by mint.
  {
    const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
    const KWIF = "6Rwcmkz9yiYVM5EzyMcr4JsQPGEAWhcUvLvfBperYnUt";
    const SWORD = "5tCju6YNxHq5zrA6tGndr6F7TK42mpUFmeE31cSFpump";
    const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
    const tok = (id, symbol, name, isVerified) => ({ ...JUP_TOKEN, id, symbol, name, isVerified, tags: isVerified ? ["verified"] : ["unknown"] });
    const JUP_WIF = [tok(WIF, "$WIF", "dogwifhat", true), tok(KWIF, "KWIF", "Kitten Wif Hat", true), { id: "not a mint" }, tok(SWORD, "swordcat", "cat wif sword", undefined)];
    const base = (addr, symbol, name) => ({ baseToken: { address: addr, symbol, name }, quoteToken: { address: SOL, name: "Wrapped SOL", symbol: "SOL" } });
    const OTHER_CHAINS = [DS_PAIR({ chainId: "robinhood", pairAddress: "rh", ...base("0xrh", "WIF", "dogwifhat") }), DS_PAIR({ chainId: "ethereum", pairAddress: "eth", ...base("0xeth", "WIF", "WIF") })];
    const TOP = [DS_PAIR({ pairAddress: "w1", liquidity: { usd: 100 }, ...base(WIF, "$WIF", "dogwifhat") }), DS_PAIR({ pairAddress: "k1", liquidity: { usd: 9e9 }, ...base(KWIF, "KWIF", "Kitten Wif Hat") }), DS_PAIR({ pairAddress: "s1", ...base(SWORD, "swordcat", "cat wif sword") })];
    const ALL = [DS_PAIR({ pairAddress: "w1", liquidity: { usd: 100 }, ...base(WIF, "$WIF", "dogwifhat") }), DS_PAIR({ pairAddress: "w2", liquidity: { usd: 5000 }, ...base(WIF, "$WIF", "dogwifhat") }), DS_PAIR({ pairAddress: "wq", liquidity: { usd: 1e12 }, baseToken: { address: BONK, symbol: "Bonk", name: "Bonk" }, quoteToken: { address: WIF, symbol: "$WIF" } })];
    const route = ({ search = OTHER_CHAINS, jup = () => Promise.resolve(jsonRes(JUP_WIF)), top = () => Promise.resolve(jsonRes(TOP)), all = () => Promise.resolve(jsonRes(ALL)) } = {}) => (url) => {
      if (urlMatches(url, "api.dexscreener.com", "/latest/dex/search") && new URL(url).searchParams.has("q")) return Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: search }));
      if (urlMatches(url, "api.jup.ag", "/tokens/v2/search") && new URL(url).searchParams.has("query")) return jup(url);
      if (urlMatches(url, "api.dexscreener.com", "/tokens/v1/solana/")) return top(url);
      if (urlMatches(url, "api.dexscreener.com", "/token-pairs/v1/solana/")) return all(url);
      return Promise.reject(new Error("bad url " + url));
    };
    stub(route());
    r = await h("sol-token-search")({ query: "wif", limit: 10 });
    const order = r.pairs.map((p) => p.pairAddress).join(",");
    ok(order === "w2,w1,k1,s1,wq", `search fallback: the first mint's pairs by liquidity, then the other mints in rank order, then quote-side pairs (got ${order})`);
    ok(r.totalSolanaPairs === 5 && r.returned === 5 && r.matched === 5 && r.complete === true, "search fallback: w1 from both reads is deduped by pair address");
    ok(r.fallback.ran === true && r.fallback.why === "no-solana-pairs" && r.fallback.status === "found", `search fallback: says why it ran (${JSON.stringify(r.fallback).slice(0, 120)})`);
    ok(r.fallback.mints.map((m) => m.mint).join(",") === [WIF, KWIF, SWORD].join(",") && !("isVerified" in r.fallback.mints[0]) && r.fallback.mints[0].symbol === "$WIF", "search fallback: listed mints first, invalid ids dropped, no outside verified flag");
    ok(calls.some((c) => c.url === `https://api.dexscreener.com/tokens/v1/solana/${WIF},${KWIF},${SWORD}`) && calls.some((c) => c.url === `https://api.dexscreener.com/token-pairs/v1/solana/${WIF}`), "search fallback: pairs read by mint for Solana");
    ok(calls.length === 4 && /token index/.test(r.note), "search fallback: four reads, and the note explains the order");
    ok(r.credit === JUPITER_ATTRIBUTION, "search fallback: an answer whose mints came from the token index carries its credit");
    // The index's verified flag never reorders its mints: an unflagged mint the
    // index ranks first stays first.
    stub(route({ jup: () => Promise.resolve(jsonRes([tok(SWORD, "swordcat", "cat wif sword", undefined), tok(WIF, "$WIF", "dogwifhat", true), tok(KWIF, "KWIF", "Kitten Wif Hat", true)])) }));
    r = await h("sol-token-search")({ query: "wif", limit: 10 });
    ok(r.fallback.mints.map((m) => m.mint).join(",") === [SWORD, WIF, KWIF].join(",") && !JSON.stringify(r).includes("isVerified"), `search fallback: mints keep the token index's own order, never ranked by its verified flag (got ${r.fallback.mints.map((m) => m.symbol).join(",")})`);
    ok(!/verified/i.test(SOLANA_INTEL_TOOLS.find((x) => x.slug === "sol-token-search").description), "the listing never says the index's mints are verified");

    // Solana rows that do not match the query: they follow the mints' pairs.
    stub(route({ search: [...OTHER_CHAINS, DS_PAIR({ pairAddress: "d1", ...base(BONK, "DOGE", "not it") }), DS_PAIR({ pairAddress: "w2", ...base(WIF, "XYZ", "relabeled") })] }));
    r = await h("sol-token-search")({ query: "WIF", limit: 30 });
    ok(r.pairs.map((p) => p.pairAddress).join(",") === "w2,w1,k1,s1,d1,wq" && r.fallback.why === "no-matching-solana-pairs", `search fallback: unmatched search rows after the mints' pairs, deduped (got ${r.pairs.map((p) => p.pairAddress).join(",")})`);

    // Matching is folded: "$WIF" answers "wif", a word of the query counts.
    ok(__test.pairMatchesQuery({ base: { symbol: "$WIF", name: "dogwifhat" } }, "wif") && __test.pairMatchesQuery({ base: { symbol: "WIF" } }, "WIF/SOL") && __test.pairMatchesQuery({ base: { address: WIF } }, WIF) && !__test.pairMatchesQuery({ base: { symbol: "KWIF", name: "Kitten Wif Hat" } }, "wif"), "search: query match folds case and symbols, reads words, and takes a mint");

    // Fallback upstream failure with Solana rows in hand: answer them, flagged.
    stub(route({ search: [DS_PAIR({ pairAddress: "d1", ...base(BONK, "DOGE", "not it") })], jup: () => Promise.resolve(textRes("x", 500)) }));
    r = await h("sol-token-search")({ query: "wif" });
    ok(r.pairs.length === 1 && r.pairs[0].pairAddress === "d1" && r.fallback.status === "unavailable" && r.fallback.unavailable.upstream === "Jupiter" && r.fallback.unavailable.reason === "upstream-error", `search fallback: Jupiter 500 -> the search's rows, fallback marked unavailable (${JSON.stringify(r.fallback.unavailable)})`);
    ok(r.complete === false && r.truncated === true && /relevance order/.test(r.note), "search fallback: an unavailable fallback is never a complete answer");
    ok(!("credit" in r), "search fallback: a token index that did not answer is not credited");

    // Nothing found and the fallback did not answer: a 5xx, never a hollow 200.
    stub(route({ jup: () => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })) }));
    try { await h("sol-token-search")({ query: "wif" }); ok(false, "search fallback: Jupiter deadline with no rows resolved"); }
    catch (e) { ok(e.statusCode === 503 && /^Jupiter did not answer the token search read/.test(e.message), `search fallback: Jupiter deadline with no rows -> 503 (got ${e.statusCode} "${e.message}")`); }
    stub(route({ jup: () => Promise.resolve(textRes("x", 500)) }));
    await throws(h("sol-token-search")({ query: "wif" }), 502, "search fallback: Jupiter 500 with no rows -> 502");
    stub(route({ top: () => Promise.resolve(textRes("x", 502)), all: () => Promise.resolve(textRes("x", 429)) }));
    await throws(h("sol-token-search")({ query: "wif" }), 502, "search fallback: both pair reads fail with no rows -> 5xx");
    stub(route({ jup: () => Promise.resolve(jsonRes({ error: "bad" }, 400)) }));
    await throws(h("sol-token-search")({ query: "wif" }), 503, "search fallback: Jupiter 4xx with no rows -> 503, not a 422 blaming the query");
    // A definite Jupiter 4xx is Jupiter's own answer: attributed upstream.
    try { await h("sol-token-search")({ query: "wif" }); ok(false, "search fallback: Jupiter 4xx with no rows resolved"); }
    catch (e) { ok(e.statusCode === 503 && e.attribution === "upstream" && /read answered with a refusal \(HTTP 4xx\) instead of results/.test(e.message) && !/did not answer/.test(e.message), `search fallback: Jupiter 4xx with no rows is attributed upstream and says it answered (got ${e.statusCode} ${e.attribution} "${e.message}")`); }
    // The call's budget runs out during the pair search, before the Jupiter
    // read is sent: no request left, so the 503 is ours (budget-spent).
    {
      const realNow = Date.now;
      let jupCalls = 0;
      const routed = route({ jup: () => { jupCalls++; return Promise.resolve(jsonRes(JUP_WIF)); } });
      stub((url) => {
        // The pair search is answered at the very end of the call's budget.
        if (urlMatches(url, "api.dexscreener.com", "/latest/dex/search")) { const t = realNow(); Date.now = () => t + __test.DEADLINES.HANDLER_BUDGET_MS; }
        return routed(url);
      });
      try { await h("sol-token-search")({ query: "wif" }); ok(false, "search fallback: spent budget with no rows resolved"); }
      catch (e) { ok(e.statusCode === 503 && e.attribution === "ours" && e.hint === "budget-spent" && jupCalls === 0 && /^Solana token search found no pairs\. No Jupiter token search read was sent: our \d+ s limit for this call was used up by its earlier steps\. Retry shortly\.$/.test(e.message), `search fallback: budget spent before the Jupiter read -> 503 attributed ours, budget-spent, no request sent (got ${e.statusCode} ${e.attribution} ${e.hint} ${jupCalls} "${e.message}")`); }
      finally { Date.now = realNow; }
    }

    // One pair read fails: what the other read gave, flagged partial.
    stub(route({ all: () => Promise.resolve(textRes("x", 500)) }));
    r = await h("sol-token-search")({ query: "wif" });
    ok(r.pairs.map((p) => p.pairAddress).join(",") === "w1,k1,s1" && r.fallback.status === "partial" && r.fallback.unavailable.step === "token pairs" && r.complete === false, `search fallback: one pair read down -> partial answer, not complete (got ${r.pairs.map((p) => p.pairAddress).join(",")} ${r.fallback.status})`);
    ok(JSON.stringify(r.source) === JSON.stringify(["dexscreener", "jupiter"]), `search fallback: the answer names both sources when the fallback ran (got ${JSON.stringify(r.source)})`);

    // One pair read fails and the one that answered holds no Solana pair:
    // zero rows with a read down is a 5xx (not charged), never an empty 200
    // that reads as "no such token" (status "partial", 2026-11-07 review).
    const NON_SOL = [DS_PAIR({ chainId: "ethereum", pairAddress: "e1", ...base("0xe1", "WIF", "WIF") })];
    stub(route({ top: () => Promise.resolve(jsonRes(NON_SOL)), all: () => Promise.resolve(textRes("x", 500)) }));
    await throws(h("sol-token-search")({ query: "wif" }), 502, "search fallback: token pairs read down and the other read holds no Solana pair -> 5xx, not an empty 200");
    stub(route({ top: () => Promise.resolve(textRes("x", 502)), all: () => Promise.resolve(jsonRes([])) }));
    await throws(h("sol-token-search")({ query: "wif" }), 502, "search fallback: pairs-by-mint read down and the other read empty -> 5xx");
    stub(route({ top: () => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), all: () => Promise.resolve(jsonRes([])) }));
    try { await h("sol-token-search")({ query: "wif" }); ok(false, "search fallback: a pair read deadline with no rows resolved"); }
    catch (e) { ok(e.statusCode >= 500 && e.statusCode < 600, `search fallback: a pair read deadline with no rows -> 5xx (got ${e.statusCode})`); }

    // Fallback ran and found nothing, every read answering: a complete empty
    // 200 that still names both sources.
    stub(route({ jup: () => Promise.resolve(jsonRes([])) }));
    r = await h("sol-token-search")({ query: "wif" });
    ok(r.pairs.length === 0 && r.complete === true && r.fallback.status === "nothing-found" && JSON.stringify(r.source) === '["dexscreener","jupiter"]', `search fallback: nothing found with every read answering -> complete empty 200 naming both sources (${JSON.stringify(r.source)})`);
  }

  // --------------------------------------------------------------------------
  // sol-trending
  // --------------------------------------------------------------------------
  stub((url) => {
    if (url === "https://api.dexscreener.com/token-boosts/top/v1") return Promise.resolve(jsonRes(DS_BOOSTS));
    if (url === "https://api.dexscreener.com/token-profiles/latest/v1") return Promise.resolve(jsonRes(DS_PROFILES));
    return Promise.reject(new Error("bad url " + url));
  });
  r = await h("sol-trending")({ limit: 10 });
  ok(calls.length === 2, "trending: both lists fetched in one call");
  ok(r.boosts.length === 2 && r.boosts[0].mint === PUMP && r.boosts[0].boostAmount === 500 && r.boosts[0].links.length === 2, "trending: boosts solana-only, amount + links");
  ok(r.profiles.length === 1 && r.profiles[0].mint === "AiRG" && r.profiles[0].communityTakeover === true, "trending: profiles solana-only, cto flag");
  ok(r.counts.boostsSolana === 2 && r.counts.boostsAll === 3 && r.counts.profilesSolana === 1 && r.counts.profilesAll === 2, "trending: counts");
  ok(r.boosts[0].boostSharePct === 83.3 && r.boosts[1].boostSharePct === 16.7 && r.analysis.boostTotal === 600 && r.analysis.top5BoostSharePct === 100, `trending: boost shares over the Solana spend (${r.boosts.map((b) => b.boostSharePct)}, ${JSON.stringify(r.analysis)})`);
  ok(r.boosts[0].linkCount === 2 && r.boosts[0].hasWebsite === true && r.boosts[0].hasSocials === true && r.profiles[0].hasWebsite === false && r.profiles[0].hasSocials === true, "trending: link completeness per row");
  ok(r.analysis.communityTakeovers === 1 && Array.isArray(r.analysis.boostedAndNewlyProfiled) && r.analysis.boostedAndNewlyProfiled.length === 0 && r.profiles[0].alsoBoosted === false, "trending: takeovers and the boosted-and-profiled overlap");
  stub((url) => url.endsWith("/token-boosts/top/v1") ? Promise.resolve(jsonRes(DS_BOOSTS)) : Promise.reject(new Error("profiles must not be fetched: " + url)));
  r = await h("sol-trending")({ list: "boosts", limit: 1 });
  ok(calls.length === 1 && r.boosts.length === 1 && r.profiles === null, "trending: list=boosts fetches one endpoint, profiles null");

  // --------------------------------------------------------------------------
  // sol-price: the deepest pair per mint; decimals and slot on chain
  // --------------------------------------------------------------------------
  {
    const RPC = "https://rpc.test.invalid/solana";
    const prevRpc = process.env.SOLANA_RPC_URL;
    // Without an RPC configured: one pair read, decimals and slot null.
    delete process.env.SOLANA_RPC_URL;
    stub((url) => url === `https://api.dexscreener.com/tokens/v1/solana/${SOL},${JUP},${PUMP},${USDC}` ? Promise.resolve(jsonRes(DS_PRICES)) : Promise.reject(new Error("bad url " + url)));
    r = await h("sol-price")({ mints: [SOL, JUP, PUMP, JUP, USDC] });
    ok(calls.length === 1 && r.count === 3 && r.missing.length === 1 && r.missing[0] === PUMP, `price: one read for the batch, duplicates collapsed, an unpriced mint under missing (${calls.length} reads)`);
    ok(r.prices[SOL].priceUsd === 93.7085 && r.prices[SOL].priceChange24hPct === 3.93 && r.priceFrom[SOL] === "base", "price: the deepest base-side pair sets price and 24h change, not a thinner pair");
    ok(r.prices[SOL].liquidityUsd === 51_001_000, `price: liquidity sums every Solana pair read that holds the mint, base or quote, each once (${r.prices[SOL].liquidityUsd})`);
    ok(Math.abs(r.prices[USDC].priceUsd - 93.7085 / 93.7) < 1e-9 && r.prices[USDC].priceChange24hPct === null && r.priceFrom[USDC] === "quote", `price: a quote-only mint is priced from its pair, with no change figure (${r.prices[USDC].priceUsd})`);
    ok(r.prices[SOL].decimals === null && r.prices[SOL].blockId === null && r.source === "dexscreener", "price: no RPC configured, decimals and slot stay null");
    // With an RPC: the mint accounts are read once, in input order, beside the pair read.
    process.env.SOLANA_RPC_URL = RPC;
    stub((url, opts) => {
      if (url === RPC) { const b = JSON.parse(opts.body); ok(b.method === "getMultipleAccounts" && b.params[0].join(",") === [SOL, JUP].join(",") && b.params[1].encoding === "jsonParsed", "price: one getMultipleAccounts read for the mints, jsonParsed"); return Promise.resolve(jsonRes(RPC_MINTS([9, 6]))); }
      return urlMatches(url, "api.dexscreener.com", "/tokens/v1/solana/") ? Promise.resolve(jsonRes(DS_PRICES)) : Promise.reject(new Error("bad url " + url));
    });
    r = await h("sol-price")({ mints: `${SOL},${JUP}` });
    ok(r.count === 2 && r.prices[SOL].decimals === 9 && r.prices[JUP].decimals === 6 && r.prices[JUP].blockId === 440919037, "price: comma-string input; decimals and the slot come from the chain");
    // The chain read failing leaves the prices whole.
    stub((url) => (url === RPC ? Promise.resolve(textRes("x", 500)) : Promise.resolve(jsonRes(DS_PRICES))));
    r = await h("sol-price")({ mints: [SOL] });
    ok(r.count === 1 && r.prices[SOL].priceUsd === 93.7085 && r.prices[SOL].decimals === null && r.prices[SOL].blockId === null, "price: an RPC failure leaves decimals and slot null, never the call");
    // Past the pair index's 30 addresses a request, the batch is read in two.
    const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const many = Array.from({ length: 31 }, (_, k) => `${"So1".padEnd(42, "1")}${B58[k]}`);
    stub((url) => (url === RPC ? Promise.resolve(jsonRes(RPC_MINTS([]))) : Promise.resolve(jsonRes([]))));
    r = await h("sol-price")({ mints: many });
    ok(calls.filter((c) => isHost(c.url, "api.dexscreener.com")).length === 2 && r.missing.length === 31, `price: ${many.length} mints are read in two pair requests`);
    if (prevRpc === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpc;
    // The pricing rule, offline.
    ok(priceOfMint(PUMP, DS_PRICES) === null, "priceOfMint: no pair holds the mint, null");
    ok(priceOfMint(SOL, [PRICE_PAIR("z", SOL, USDC, 0, 0, 9e9, 1)]) === null, "priceOfMint: a pair with no price never prices the mint");
  }

  // --------------------------------------------------------------------------
  // The token index lookup the token brief reads (not a catalog route)
  // --------------------------------------------------------------------------
  stub((url) => url === `https://api.jup.ag/tokens/v2/search?query=${JUP}` ? Promise.resolve(jsonRes([JUP_TOKEN_OTHER, JUP_TOKEN])) : Promise.reject(new Error("bad url " + url)));
  r = await tokenIndexLookup(JUP, 5);
  ok(r.count === 2 && r.tokens[0].mint === JUP && r.tokens[1].symbol === "jlUSDC", "lookup: exact mint match sorted first");
  const t0 = r.tokens[0];
  ok(t0.holderCount === 835540 && t0.marketCapUsd === 675335464.9800633 && !("organicScore" in t0) && !("isVerified" in t0) && !("organicScoreLabel" in t0) && !t0.tags.some((x) => /verif|strict/.test(x)), "lookup: profile fields; no outside verified flag, score or rating tag");
  ok(t0.audit.mintAuthorityDisabled === true && t0.audit.topHoldersPct === 15.28 && t0.firstPool.id === "2psp", "lookup: audit + first pool");
  ok(t0.stats24h.numTraders === 1191 && t0.stats24h.priceChangePct === -2.4, "lookup: 24h stats");

  // --------------------------------------------------------------------------
  // Upstream error mapping (every class, no body relayed)
  // --------------------------------------------------------------------------
  const SECRET_BODY = "UPSTREAM-SECRET-DETAIL-xyz";
  stub(() => Promise.resolve(textRes(SECRET_BODY, 429)));
  await throws(h("sol-token-safety")({ mint: JUP }), 503, "429 -> 503");
  stub(() => Promise.resolve(textRes(SECRET_BODY, 500)));
  await throws(h("sol-token-report")({ mint: JUP }), 502, "500 -> 502");
  stub(() => Promise.resolve(textRes(SECRET_BODY, 503)));
  await throws(h("sol-token-pairs")({ mint: JUP }), 502, "503 -> 502");
  stub(() => Promise.resolve(textRes(SECRET_BODY, 502)));
  await throws(h("sol-trending")({}), 502, "502 -> 502");
  stub(() => Promise.resolve(jsonRes({ error: SECRET_BODY }, 400)));
  await throws(h("sol-token-holders")({ mint: JUP }), 422, "upstream 400 (invalid mint) -> 422");
  stub(() => Promise.resolve(textRes("Route not found", 404)));
  await throws(h("sol-price")({ mints: [SOL] }), 422, "404 -> 422");
  stub(() => Promise.resolve(textRes(SECRET_BODY, 403)));
  await throws(tokenIndexLookup("x"), 502, "403 -> 502");
  stub(() => Promise.resolve(textRes("<html>cloudflare</html>", 200)));
  await throws(h("sol-token-search")({ query: "x" }), 502, "non-JSON 200 -> 502");
  // Deadline expiry (AbortSignal.timeout rejects with TimeoutError) is our own
  // limit passing, and a reset connection proves nothing about whose side
  // failed: each is a 503 naming the upstream and the step, attributed "ours"
  // or "unknown", never a 504 and never charged.
  stub(() => Promise.reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })));
  try { await h("sol-token-safety")({ mint: JUP }); ok(false, "deadline expiry resolved"); }
  catch (e) { ok(e.statusCode === 503 && e.attribution === "ours" && e.hint === "our-deadline" && /^(RugCheck did not answer the report summary|Jupiter did not answer the token search) read within our \d+ s limit/.test(e.message), `deadline expiry -> 503 naming upstream and step, attributed to our own limit (got ${e.statusCode} "${e.message}")`); }
  stub(() => Promise.reject(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })));
  try { await tokenIndexLookup(JUP); ok(false, "connection reset resolved"); }
  catch (e) { ok(e.statusCode === 503 && e.attribution === "unknown" && e.hint === "connect-failed" && /^Jupiter is unreachable from here \(token search read/.test(e.message), `connection reset -> 503 naming upstream and step, attribution unknown (got ${e.statusCode} "${e.message}")`); }
  // One leg failing fails the parallel tool (no half answers billed as whole).
  stub((url) => url.includes("rugcheck") ? Promise.resolve(jsonRes(RC_SUMMARY)) : Promise.resolve(textRes("x", 500)));
  await throws(h("sol-token-safety")({ mint: JUP }), 502, "safety: Jupiter leg 500 -> whole call 502");

  // No upstream body text may reach the buyer on any error path.
  const errs = [];
  for (const [status, body] of [[429, SECRET_BODY], [500, SECRET_BODY], [400, JSON.stringify({ error: SECRET_BODY })], [418, SECRET_BODY]]) {
    stub(() => Promise.resolve(textRes(body, status)));
    try { await h("sol-token-safety")({ mint: JUP }); } catch (e) { errs.push(e.message); }
  }
  ok(errs.length === 4 && errs.every((m) => !m.includes(SECRET_BODY) && !m.includes("xyz")), "no upstream error body is relayed in any error message");

  // The timeout signal is an AbortSignal with a bounded deadline on every call.
  stub((url, opts) => { ok(opts.signal instanceof AbortSignal, "request carries an AbortSignal (timeout)"); return Promise.resolve(jsonRes(DS_PRICES)); });
  await h("sol-price")({ mints: [SOL] });

  // A STALLED upstream, through the real signal: the stub never answers and
  // rejects only when the signal the tool passed aborts, the way undici does.
  // The tool answers its 503 at the summary cap, not at some longer wait.
  const D = __test.DEADLINES;
  const stall = (url, opts) => new Promise((_, reject) => { opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), { once: true }); });
  // AbortSignal.timeout's timer is unref'd (a server's listener keeps its loop
  // alive; this script has nothing else), so hold the loop open for the stalls.
  const keepAlive = setInterval(() => {}, 1000);
  {
    stub(stall);
    const t0 = Date.now();
    let err = null;
    try { await h("sol-token-safety")({ mint: JUP }); } catch (e) { err = e; }
    const ms = Date.now() - t0;
    ok(err?.statusCode === 503 && /^RugCheck did not answer the report summary read within our 8 s limit/.test(err?.message || "") && ms >= D.RUGCHECK_SUMMARY_MS - 50 && ms < D.RUGCHECK_SUMMARY_MS + 1500,
      `a stalled RugCheck summary answers the deadline 503 at the summary cap (${ms} ms, got ${err?.statusCode} "${err?.message}")`);
    ok(ms < D.HANDLER_BUDGET_MS, `the safety read answers inside the handler budget (${ms} ms < ${D.HANDLER_BUDGET_MS})`);
  }
  // The safety tool's optional full-report fill is bounded by its own short
  // cap: a stalled report leaves the blocks null and the answer still lands.
  {
    stub((url, opts) => url.endsWith("/report/summary") ? Promise.resolve(jsonRes(RC_SUMMARY_CLEAN)) : url.endsWith("/report") ? stall(url, opts) : Promise.resolve(jsonRes([])));
    const t0 = Date.now();
    const out = await h("sol-token-safety")({ mint: PUMP });
    const ms = Date.now() - t0;
    ok(out.fullReport?.read === false && out.fullReport.why === "deadline-or-refused" && out.token === null && !("riskLevel" in out) && ms >= D.RUGCHECK_FALLBACK_MS - 50 && ms < D.RUGCHECK_FALLBACK_MS + 1500 && D.RUGCHECK_FALLBACK_MS < D.RUGCHECK_REPORT_MS,
      `a stalled report fill gives up at its own ${D.RUGCHECK_FALLBACK_MS} ms cap and the safety answer still lands (${ms} ms, ${JSON.stringify(out.fullReport)})`);
  }
  // The RPC fallback is bounded: with RugCheck publishing no holder table and
  // the RPC stalling, the holders tool still answers (the table is optional)
  // at the RPC cap, says which read did not finish, and the partial fields
  // read zero rows of a zero-row table rather than a complete list.
  {
    const prevRpc = process.env.SOLANA_RPC_URL;
    process.env.SOLANA_RPC_URL = "https://rpc.test.invalid/";
    stub((url, opts) => url.includes("rugcheck") ? Promise.resolve(jsonRes({ ...RC_REPORT, topHolders: [] })) : stall(url, opts));
    const t0 = Date.now();
    let out = null, err = null;
    try { out = await h("sol-token-holders")({ mint: JUP, limit: 5 }); } catch (e) { err = e; }
    const ms = Date.now() - t0;
    if (prevRpc === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpc;
    const rpcCalls = calls.filter((c) => isHost(c.url, "rpc.test.invalid")).length;
    ok(!err && Array.isArray(out?.holders) && out.holders.length === 0 && out.holdersSource === null && out.returned === 0 && out.matched === 0 && out.complete === false && out.truncated === true && out.maxHolders === 20,
      `a stalled RPC leaves the optional table empty, and the partial fields say the answer is NOT complete (${err ? "threw " + err.statusCode : JSON.stringify({ holders: out?.holders?.length, returned: out?.returned, matched: out?.matched, complete: out?.complete })})`);
    ok(/Solana RPC did not answer within its deadline/.test(out?.note || ""), `the note names the read that did not finish (got: ${out?.note})`);
    ok(rpcCalls === 1 && ms >= D.RPC_MS - 50 && ms < D.RPC_MS + 1500, `one RPC read, answered at the RPC cap (${rpcCalls} read(s), ${ms} ms)`);
  }
  clearInterval(keepAlive);
  // A budget too small for an optional read skips it before any egress.
  {
    stub(() => { ok(false, "an RPC read was started with no budget for it"); return Promise.resolve(jsonRes({})); });
    const prevRpc = process.env.SOLANA_RPC_URL;
    process.env.SOLANA_RPC_URL = "https://rpc.test.invalid/";
    const r = await __test.topAccountsFromRpc(JUP, 1, { remaining: () => D.RPC_FLOOR_MS - 1 });
    if (prevRpc === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpc;
    ok(r.rows === null && r.why === "budget" && calls.length === 0, `a spent budget skips the RPC table with why=budget and no egress (got ${JSON.stringify(r)}, ${calls.length} call(s))`);
    const b = __test.budgetOf(100);
    ok(b.remaining() > 0 && b.remaining() <= 100, "a budget counts down from its total");
    // The deadlines compose: every single read cap sits inside the handler
    // budget, and the report cap leaves at least the RPC floor behind it, so the
    // holder-table fallback can start after a slow report instead of being
    // skipped every time the report is slow.
    ok([D.RUGCHECK_REPORT_MS, D.RUGCHECK_SUMMARY_MS, D.JUPITER_MS, D.DEXSCREENER_MS, D.RPC_MS].every((cap) => cap < D.HANDLER_BUDGET_MS) && D.RUGCHECK_REPORT_MS + D.RPC_FLOOR_MS <= D.HANDLER_BUDGET_MS,
      `every read cap sits inside the handler budget and the report cap leaves the RPC floor (${JSON.stringify(D)})`);
  }
} finally {
  restore();
}

// RugCheck answers "unable to generate report" for every mint while its report
// builder is down (2026-09-25): that is a retryable upstream 503, never a 422
// blaming the buyer's mint. A genuinely invalid mint still reads 422.
{
  const JUPM = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  stub(async () => jsonRes({ error: "unable to generate report" }, 400));
  await throws(h("sol-token-report")({ mint: JUPM }), 503, "rugcheck outage (400 unable to generate report) is upstream, not the mint");
  stub(async () => jsonRes({ error: "unable to generate report" }, 404));
  await throws(h("sol-token-report")({ mint: JUPM }), 503, "rugcheck outage (404 unable to generate report) is upstream, not the mint");
  stub(async () => jsonRes({ error: "invalid token mint" }, 400));
  await throws(h("sol-token-report")({ mint: JUPM }), 422, "an invalid mint still reads 422");
  restore();
}

// One host serves keyed and keyless calls, so the key alone decides the plan:
// key present = the key rides every token index read, no key = a keyless
// read of the same host. The key is sent only to the configured host.
ok(jupiterBase({}) === "https://api.jup.ag" && jupiterBase({ JUPITER_API_KEY: "k-test" }) === "https://api.jup.ag", "Jupiter: one default host, with a key and without one");
ok(jupiterBase({ JUPITER_API_BASE: "https://gw.example/" }) === "https://gw.example", "Jupiter: JUPITER_API_BASE overrides the host (trailing slash dropped)");
ok(jupiterBase({ JUPITER_API_BASE: "http://evil.example" }) === "https://api.jup.ag" && jupiterBase({ JUPITER_API_BASE: "https://x.example/path" }) === "https://api.jup.ag", "Jupiter: a non-https or path-bearing base is refused, falling back to the default");
const kenv = { JUPITER_API_KEY: "k-test" };
ok(jupiterHeaders("https://api.jup.ag/tokens/v2/search?query=x", kenv)["x-api-key"] === "k-test", "Jupiter: key present, the key rides requests to the default host with no other setting");
ok(!jupiterHeaders("https://api.rugcheck.xyz/v1/x", kenv)["x-api-key"] && !jupiterHeaders("https://api.jup.ag.evil.example/x", kenv)["x-api-key"] && !jupiterHeaders("https://lite-api.jup.ag/x", kenv)["x-api-key"], "Jupiter: the key never goes to another host, including a lookalike");
ok(jupiterHeaders("https://gw.example/x", { ...kenv, JUPITER_API_BASE: "https://gw.example" })["x-api-key"] === "k-test" && !jupiterHeaders("https://api.jup.ag/x", { ...kenv, JUPITER_API_BASE: "https://gw.example" })["x-api-key"], "Jupiter: with an override the key follows the configured host only");
ok(Object.keys(jupiterHeaders("https://api.jup.ag/tokens/v2/search", {})).length === 0 && Object.keys(jupiterHeaders("https://api.jup.ag/x", { JUPITER_API_KEY: "  " })).length === 0, "Jupiter: no key configured (or a blank one), no header: a keyless read");
{
  // The caller path: the handler's own read carries the key when one is set,
  // and no key header when none is.
  const prevKey = process.env.JUPITER_API_KEY, prevBase = process.env.JUPITER_API_BASE;
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, key: new Headers(init?.headers || {}).get("x-api-key") });
    if (u.startsWith("https://api.rugcheck.xyz/")) return jsonRes({ tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", lpLockedPct: 60, risks: [] });
    if (u.startsWith("https://api.jup.ag/tokens/v2/search")) return jsonRes([JUP_TOKEN]);
    throw new Error("unexpected url " + u);
  };
  try {
    delete process.env.JUPITER_API_BASE;
    process.env.JUPITER_API_KEY = "k-live-path";
    await h("sol-token-safety")({ mint: JUP });
    const keyed = seen.find((c) => c.url.startsWith("https://api.jup.ag/"));
    ok(keyed && keyed.key === "k-live-path", "Jupiter: with a key set, the tool's token index read goes to the keyed host with the key");
    ok(seen.filter((c) => !c.url.startsWith("https://api.jup.ag/")).every((c) => c.key === null), "Jupiter: no other upstream of the same call sees the key");
    seen.length = 0;
    delete process.env.JUPITER_API_KEY;
    await h("sol-token-safety")({ mint: JUP });
    const keyless = seen.find((c) => c.url.startsWith("https://api.jup.ag/"));
    ok(keyless && keyless.key === null, "Jupiter: with no key, the same read is keyless on the same host");
  } finally {
    globalThis.fetch = realFetch;
    if (prevKey === undefined) delete process.env.JUPITER_API_KEY; else process.env.JUPITER_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.JUPITER_API_BASE; else process.env.JUPITER_API_BASE = prevBase;
  }
}

// RugCheck credit: on the answers and the published examples; the catalog
// text is unchanged (sol-token-safety keeps Jupiter's sentence there).
for (const slug of ["sol-token-report", "sol-token-holders"]) {
  const t = SOLANA_INTEL_TOOLS.find((x) => x.slug === slug);
  ok(t.credit === RUGCHECK_ATTRIBUTION && !t.description.includes(RUGCHECK_ATTRIBUTION), `${slug}: answers carry the RugCheck credit, the catalog text is unchanged`);
}
{
  const t = SOLANA_INTEL_TOOLS.find((x) => x.slug === "sol-token-safety");
  ok(t.attribution === "jupiter" && t.description.endsWith(JUPITER_ATTRIBUTION), "sol-token-safety: description keeps Jupiter's sentence");
}
{
  const t = SOLANA_INTEL_TOOLS.find((x) => x.slug === "sol-token-safety");
  ok(t.credit === `${RUGCHECK_ATTRIBUTION} ${JUPITER_ATTRIBUTION}` && t.discovery.output.example.credit === t.credit, "sol-token-safety: answers and the published example credit both sources");
}
for (const slug of ["sol-token-report", "sol-token-holders"]) {
  ok(SOLANA_INTEL_TOOLS.find((x) => x.slug === slug).discovery.output.example.credit === RUGCHECK_ATTRIBUTION, `${slug}: published example carries the RugCheck credit`);
}

// A tool listed whatever RUGCHECK_TOOLS says never points a buyer at one the
// switch unlists (src/rugcheck-switch.js): its description, its example and
// every note string in the kit's source name only tools that are always listed.
{
  const { RUGCHECK_SLUGS } = await import("../src/rugcheck-switch.js");
  const { readFileSync } = await import("node:fs");
  const names = [...RUGCHECK_SLUGS];
  const named = (text) => names.filter((n) => new RegExp(`\\b${n}\\b`).test(text));
  for (const t of SOLANA_INTEL_TOOLS.filter((x) => !RUGCHECK_SLUGS.has(x.slug))) {
    const hits = named(`${t.description} ${JSON.stringify(t.discovery || {})}`);
    ok(hits.length === 0, `${t.slug}: names no switched-off tool (${hits.join(", ") || "none"})`);
  }
  const src = readFileSync(new URL("../src/tools/solana-intel-kit.js", import.meta.url), "utf8");
  const notes = [...src.matchAll(/^const (\w+_NOTE) = (["`])([\s\S]*?)\2;$/gm)];
  const noteHits = notes.filter(([, , , body]) => named(body).length).map(([, n]) => n);
  ok(notes.length >= 2 && noteHits.length === 0, `the kit's answer notes name no switched-off tool (${notes.length} read; naming one: ${noteHits.join(", ") || "none"})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
