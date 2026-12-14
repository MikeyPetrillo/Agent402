// scripts/test-solana-intel-kit.js
// Offline tests for src/tools/solana-intel-kit.js. No network: globalThis.fetch
// is stubbed per case (same pattern as scripts/test-cert-transparency.js).
//
// Covers: catalog envelope, input validation (400 before any egress), output
// shapes on fixtures cut from live responses (2026-08-22), the upstream error
// mapping (429 -> 503, 5xx -> 502, 400/404 -> 422, non-JSON -> 502, transport
// deadline expiry or transport failure -> 503 naming the upstream and the
// step), and that every request goes to one of the
// allowed hosts (the two public sources and the chain lane) with the
// validated mint in the path.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { isHost, urlMatches } from "./lib/url-host.js";
import { SOLANA_INTEL_TOOLS, MINTS, __test, pricePoolsOf, chainPriceOf, SOL_USD_POOL, PAIR_INDEX_FIGURES, SOL_PRICE_MAX_MINTS } from "../src/tools/solana-intel-kit.js";
import { POOL_PROGRAMS, base58Of, decodePool, decodeMint, decodeTokenMetadata, tokenAccountAmount, poolPriceAinB } from "../src/tools/solana-pool-price.js";
import { RUGCHECK_ATTRIBUTION } from "../src/data-attribution.js";
import { WHIRL, CPMM, B58, b58bytes, b64, MINT_PARSED, METADATA, MINT_BYTES, SQRT_POOL, VAULT_POOL, TOKEN_ACCOUNT, rpcResult } from "./lib/solana-chain-fixtures.js";
import { TOKEN_FACTS_NOTICE } from "../src/token-claims.js";

const realFetch = globalThis.fetch;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const h = (slug) => SOLANA_INTEL_TOOLS.find((t) => t.slug === slug).handler;

const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const textRes = (text, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => text });

const ALLOWED_HOSTS = new Set(["api.rugcheck.xyz", "api.dexscreener.com", "rpc.test.invalid", "solana-rpc.publicnode.com"]);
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
  tokenMeta: { name: "Jupiter", symbol: "JUP", uri: "https://static.token.example/metadata.json", mutable: true, updateAuthority: "61aq585V8cR2sZBeawJFt2NPqmN7zDi1sws4KLs5xHXV" },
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
  info: { imageUrl: "https://cdn/x.png", websites: [{ url: "https://token.example" }], socials: [] },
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
// ---- chain fixtures (scripts/lib/solana-chain-fixtures.js) ---------------
const RPC = "https://rpc.test.invalid/solana";
const PUBLIC_LANE_HOST = "solana-rpc.publicnode.com";
const rpcAnswer = (opts, table) => Promise.resolve(jsonRes(rpcResult(JSON.parse(opts.body), table)));
const rpcCalls = () => calls.filter((c) => isHost(c.url, "rpc.test.invalid") || isHost(c.url, PUBLIC_LANE_HOST)).map((c) => JSON.parse(c.opts.body));
/** Every key an answer carries, at any depth. */
function keysDeep(v, out = new Set()) {
  if (Array.isArray(v)) for (const x of v) keysDeep(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.add(k); keysDeep(x, out); }
  return out;
}
const indexFiguresIn = (answer) => PAIR_INDEX_FIGURES.filter((k) => keysDeep(answer).has(k));
const VAULT_A = "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx", VAULT_B = "D6NdKrKNQPmRZCCnG1GqXtF7MMoHB7qR6GU5TkG59Qz1";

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
  ok(calls.length === 0, "no egress happened during validation failures");

  // --------------------------------------------------------------------------
  // sol-token-safety: the mint account on chain + the report summary
  // --------------------------------------------------------------------------
  const prevRpcSafety = process.env.SOLANA_RPC_URL;
  process.env.SOLANA_RPC_URL = RPC;
  // Ten largest accounts hold 462 of a supply of 1000 (raw units).
  const TOP_ACCOUNTS = [...Array.from({ length: 10 }, (_, k) => ({ address: `T${k}`, amount: k === 0 ? "300" : "18", decimals: 6 })), { address: "T10", amount: "500", decimals: 6 }];
  const safetyStub = (table, summary = RC_SUMMARY) => (url, opts) => {
    if (isHost(url, "api.rugcheck.xyz") && url.endsWith("/report/summary")) return Promise.resolve(jsonRes(summary));
    if (url === RPC) return rpcAnswer(opts, table);
    return Promise.reject(new Error("unexpected url " + url));
  };
  stub(safetyStub({ accounts: (k, idx) => (idx === 0 ? MINT_PARSED({ supply: "1000" }) : METADATA(JUP, "Jupiter", "JUP")), largest: TOP_ACCOUNTS }));
  let r = await h("sol-token-safety")({ mint: JUP });
  ok(calls.length === 3 && calls.some((c) => c.url === `https://api.rugcheck.xyz/v1/tokens/${JUP}/report/summary`), `safety: three reads, the summary URL carries the mint (${calls.length})`);
  {
    const rc = rpcCalls();
    const acct = rc.find((b) => b.method === "getMultipleAccounts");
    ok(rc.length === 2 && acct.params[0][0] === JUP && acct.params[0].length === 2 && acct.params[1].encoding === "jsonParsed" && rc.some((b) => b.method === "getTokenLargestAccounts" && b.params[0] === JUP), "safety: ONE batched account read (the mint and its metadata account) and one largest-accounts read, both for the mint");
    ok(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(acct.params[0][1]) && acct.params[0][1] !== JUP, "safety: the second address is the mint's derived metadata account");
  }
  ok(calls.every((c) => !/jup\.ag/.test(c.url)) && calls.every((c) => ALLOWED_HOSTS.has(new URL(c.url).host)), "safety: no read leaves for a token index");
  ok(r.lpLockedPct === 8.98, "safety: lpLockedPct");
  // The source's own score, risk levels and verdict words never reach the
  // answer (owner decision 2026-11-24): only facts computed here.
  ok(!["score", "scoreNormalised", "risks", "riskCounts", "riskLevel", "rugged", "verdict"].some((k) => k in r) && !/danger|"warn"|"good"/i.test(JSON.stringify(r)), "safety: no score, risk level, risk label or verdict word is passed through");
  ok(r.flags.map((f) => f.id).join() === "lp-locked-under-50" && r.flags[0].value === 8.98 && r.unknown.length === 0, `safety: the named facts found, with values (${JSON.stringify(r.flags)})`);
  ok(r.notice === TOKEN_FACTS_NOTICE, "safety: the fixed notice rides the answer");
  ok(r.token.name === "Jupiter" && r.token.symbol === "JUP" && r.token.decimals === 6, "safety: name and symbol from the metadata account, decimals from the mint account");
  ok(r.authorities.mintAuthorityDisabled === true && r.authorities.freezeAuthorityDisabled === true && r.authorities.mintAuthority === null, "safety: authorities from the mint account");
  ok(r.holders.topHoldersPct === 46.2, `safety: the ten largest accounts' share of the supply read on chain, the eleventh left out (${r.holders.topHoldersPct})`);
  // The answer shape is the one buyers had: every key still there.
  ok(JSON.stringify(Object.keys(r.token)) === '["name","symbol","decimals","holderCount","launchpad"]' && JSON.stringify(Object.keys(r.holders)) === '["topHoldersPct","devBalancePct","devMints"]' && JSON.stringify(Object.keys(r.authorities)) === '["mintAuthorityDisabled","freezeAuthorityDisabled","mintAuthority","freezeAuthority"]', "safety: the token, holders and authorities blocks keep every key");
  ok(r.token.holderCount === null && r.token.launchpad === null && r.holders.devBalancePct === null && r.holders.devMints === null, "safety: the four fields this server does not compute are null");
  ok(["token.holderCount", "token.launchpad", "holders.devBalancePct", "holders.devMints"].every((k) => typeof r.nullReasons[k] === "string" && r.nullReasons[k].length > 20) && !("holders.topHoldersPct" in r.nullReasons), `safety: each null carries its reason (${Object.keys(r.nullReasons).join(", ")})`);
  ok(JSON.stringify(r.source) === '["rugcheck","solana-rpc"]' && r.blockId === 440919037 && typeof r.fetchedAt === "string", "safety: source names the chain read, with the slot");
  ok(r.credit === RUGCHECK_ATTRIBUTION, "safety: the answer credits the report source, and no other");
  ok(r.fullReport === null && !calls.some((c) => c.url.endsWith("/report")), "safety: the chain read carried token and authorities, so the full report is never read");
  {
    // The published example has the answer's own keys.
    const ex = SOLANA_INTEL_TOOLS.find((t) => t.slug === "sol-token-safety").discovery.output.example;
    const missing = Object.keys(r).filter((k) => !(k in ex) && k !== "note" && k !== "untrustedContent");
    ok(missing.length === 0 && JSON.stringify(Object.keys(ex.token)) === JSON.stringify(Object.keys(r.token)), `safety: the published example carries the answer's keys (missing: ${missing.join(", ") || "none"})`);
  }

  // Live authorities read live, with their addresses; a token program's own
  // metadata extension names the token when there is no metadata account.
  stub(safetyStub({ accounts: (k, idx) => (idx === 0 ? MINT_PARSED({ supply: "1000", mintAuthority: "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG", freezeAuthority: "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar", extensions: [{ extension: "tokenMetadata", state: { name: "PayPal USD", symbol: "PYUSD" } }] }) : null), largest: [{ address: "T", amount: "600", decimals: 6 }] }, RC_SUMMARY_CLEAN));
  r = await h("sol-token-safety")({ mint: USDC });
  ok(r.authorities.mintAuthorityDisabled === false && r.authorities.freezeAuthorityDisabled === false && r.authorities.mintAuthority === "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG", "safety: live authorities read live, with their addresses");
  ok(["mint-authority-live", "freeze-authority-live", "top-holders-50-or-more"].every((id) => r.flags.some((f) => f.id === id)) && r.holders.topHoldersPct === 60, `safety: live authorities and a 60% top share are flags (${r.flags.map((f) => f.id).join(",")})`);
  ok(r.token.name === "PayPal USD" && r.token.symbol === "PYUSD", "safety: the token program's own metadata extension names the token");

  // No metadata anywhere: name and symbol are null, each with its reason.
  stub(safetyStub({ accounts: (k, idx) => (idx === 0 ? MINT_PARSED({ supply: "1000" }) : null), largest: TOP_ACCOUNTS }));
  r = await h("sol-token-safety")({ mint: PUMP });
  ok(r.token.name === null && r.token.symbol === null && /no name/.test(r.nullReasons["token.name"]) && /no symbol/.test(r.nullReasons["token.symbol"]) && r.token.decimals === 6, "safety: a mint with no metadata answers null name and symbol with the reason");
  // A metadata account that names another mint is not this mint's name.
  stub(safetyStub({ accounts: (k, idx) => (idx === 0 ? MINT_PARSED({ supply: "1000" }) : METADATA(USDC, "USD Coin", "USDC")), largest: TOP_ACCOUNTS }));
  r = await h("sol-token-safety")({ mint: PUMP });
  ok(r.token.name === null, "safety: a metadata account naming another mint is not read as this mint's name");

  // The largest-accounts read not answering leaves the share null with why;
  // the rest of the answer lands.
  stub(safetyStub({ accounts: (k, idx) => (idx === 0 ? MINT_PARSED({ supply: "1000" }) : METADATA(JUP, "Jupiter", "JUP")), largest: null }));
  r = await h("sol-token-safety")({ mint: JUP });
  ok(r.holders.topHoldersPct === null && /refused/.test(r.nullReasons["holders.topHoldersPct"]) && r.unknown.some((u) => u.field === "topHoldersPct" && /refused/.test(u.reason)) && r.token.symbol === "JUP", `safety: a refused largest-accounts read is a null with its reason, in nullReasons and unknown (${r.nullReasons["holders.topHoldersPct"]})`);
  // With no RPC configured the public lane reads the mint, and says the
  // largest-accounts read is not served there (no request is sent for it).
  delete process.env.SOLANA_RPC_URL;
  stub((url, opts) => (url.endsWith("/report/summary") ? Promise.resolve(jsonRes(RC_SUMMARY)) : isHost(url, PUBLIC_LANE_HOST) ? rpcAnswer(opts, { accounts: (k, idx) => (idx === 0 ? MINT_PARSED({ supply: "1000" }) : METADATA(JUP, "Jupiter", "JUP")) }) : Promise.reject(new Error("unexpected url " + url))));
  r = await h("sol-token-safety")({ mint: JUP });
  ok(rpcCalls().length === 1 && rpcCalls()[0].method === "getMultipleAccounts" && r.token.symbol === "JUP" && r.holders.topHoldersPct === null && /public chain lane/.test(r.nullReasons["holders.topHoldersPct"]), "safety: the public lane reads the mint in one request and sends no largest-accounts read");
  process.env.SOLANA_RPC_URL = RPC;

  // The chain read does not answer: the full report fills token and
  // authorities (and only those), and says so.
  stub((url, opts) => url.endsWith("/report/summary") ? Promise.resolve(jsonRes(RC_SUMMARY_CLEAN)) : url.endsWith(`/tokens/${PUMP}/report`) ? Promise.resolve(jsonRes({ ...RC_REPORT, mint: PUMP })) : Promise.resolve(textRes("x", 500)));
  r = await h("sol-token-safety")({ mint: PUMP });
  ok(calls.filter((c) => c.url.endsWith(`/tokens/${PUMP}/report`)).length === 1, `safety: a chain read that does not answer reads the full report once (${calls.length} reads)`);
  ok(!("riskLevel" in r) && !("scoreNormalised" in r) && r.flags.some((f) => f.id === "freeze-authority-live" && f.value === "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar"), "safety: a live freeze authority from the report is a flag with its address; no score");
  ok(r.token?.symbol === "JUP" && r.token.decimals === 6 && r.token.holderCount === 2873512 && r.token.launchpad === "Pump.Fun" && !("token.holderCount" in r.nullReasons), "safety: token block from the report, and a field it filled carries no null reason");
  ok(r.authorities?.mintAuthorityDisabled === true && r.authorities.freezeAuthorityDisabled === false && r.authorities.freezeAuthority === "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar", "safety: authorities from the report (a live freeze authority reads live, with its address)");
  ok(r.holders.topHoldersPct === null && r.holders.devMints === null && typeof r.nullReasons["holders.topHoldersPct"] === "string", "safety: the holders block keeps its keys, null with reasons, when the chain did not answer");
  ok(r.fullReport?.read === true && r.fullReport.needed.join(",") === "token,authorities" && r.fullReport.filled.join(",") === "token,authorities" && r.source.includes("rugcheck-report") && r.blockId === null, `safety: fullReport names what it filled (${JSON.stringify(r.fullReport)})`);

  // The report read failing is not the buyer's loss: the fields stay null,
  // the answer still lands, and fullReport says why.
  stub((url) => url.endsWith("/report/summary") ? Promise.resolve(jsonRes(RC_SUMMARY_CLEAN)) : Promise.resolve(textRes("x", 500)));
  r = await h("sol-token-safety")({ mint: PUMP });
  ok(r.token === null && r.authorities === null && r.unknown.some((u) => u.field === "mintAuthorityDisabled" && /full report/.test(u.reason)) && r.fullReport?.read === false && r.fullReport.why === "upstream-error" && !r.source.includes("rugcheck-report"), `safety: a failed report read leaves null blocks and says why (${JSON.stringify(r.fullReport)})`);

  // An address that holds no mint account: the chain answered, so the full
  // report is not read for it, and the answer says what the address is not.
  stub(safetyStub({ accounts: () => null }, RC_SUMMARY_CLEAN));
  r = await h("sol-token-safety")({ mint: PUMP });
  ok(r.token === null && r.fullReport === null && r.unknown.some((u) => /no token mint account/.test(u.reason)), `safety: an address with no mint account says so and reads no report (${JSON.stringify(r.unknown).slice(0, 160)})`);
  if (prevRpcSafety === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpcSafety;

  // Concurrent reads of one mint's full report share one request.
  stub((url) => url.endsWith(`/tokens/${JUP}/report`) ? new Promise((res) => setTimeout(() => res(jsonRes(RC_REPORT)), 20)) : Promise.reject(new Error("bad url " + url)));
  await Promise.all([h("sol-token-report")({ mint: JUP }), h("sol-token-holders")({ mint: JUP, limit: 5 })]);
  ok(calls.length === 1 && __test.reportReadsInflight() === 0, `report + holders in parallel for one mint spend one report read (${calls.length})`);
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
  const HOLDERS_RPC = "https://rpc.test.invalid/k";  // this block's own lane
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
  process.env.SOLANA_RPC_URL = HOLDERS_RPC;
  stub(rpcStub(LARGEST, OWNERS));
  r = await h("sol-token-holders")({ mint: JUP, limit: 10 });
  ok(r.holders.length === 2, "holders: HOLDERS_RPC fallback fills the table RugCheck emptied");
  ok(r.holders[0].tokenAccount === "TA1" && r.holders[0].owner === "W1", "holders: HOLDERS_RPC rows carry the owner wallet, not just the token account");
  // pct is a share of the mint's own raw supply, the figure RugCheck published,
  // never a share of the top 20 (which would read 75% for a 3-of-4 holder).
  ok(r.holders[0].pct === 30 && r.holders[1].pct === 10, "holders: HOLDERS_RPC pct is measured against total supply");
  ok(r.concentration && r.concentration.top1Pct === 30, "holders: concentration is computed on the fallback rows");
  ok(r.holdersSource === "solana-rpc" && r.source === "rugcheck+rpc", "holders: the fallback names its own source");
  ok(r.credit === RUGCHECK_ATTRIBUTION, "holders: the answer credits RugCheck (its holder count) on the fallback path too");
  // The insider flag only exists on the RugCheck path. Saying so is the
  // difference between "no insiders" and "we did not measure insiders".
  ok(r.insiderFlagAvailable === false && r.holders.every((x) => x.insider === false), "holders: insider flag declared unavailable on the HOLDERS_RPC path");
  ok(!r.note, "holders: a filled table carries no empty-data note");
  // sol-token-report shares the block and had the same hollow shape.
  stub(rpcStub(LARGEST, OWNERS));
  r = await h("sol-token-report")({ mint: JUP });
  ok((r.holders?.rows || []).length === 2 && r.holders.concentration.top1Pct === 30, "report: the same fallback fills its holders block");
  // An HOLDERS_RPC that answers nothing degrades to the honest empty, never a crash and
  // never an invented table.
  stub(rpcStub([], []));
  r = await h("sol-token-holders")({ mint: JUP });
  ok(r.holders.length === 0 && r.concentration === null && r.holdersSource === null, "holders: a silent HOLDERS_RPC leaves an honest empty");
  ok(/no top-holder table/i.test(String(r.note)), "holders: the empty case says why, naming both sources");
  // With no HOLDERS_RPC configured at all the fallback is skipped, not attempted.
  process.env.SOLANA_RPC_URL = "";
  stub(() => Promise.resolve(jsonRes(RC_NO_HOLDERS)));
  r = await h("sol-token-holders")({ mint: JUP });
  ok(r.holders.length === 0 && calls.every((c) => new URL(c.url).host === "api.rugcheck.xyz"), "holders: no HOLDERS_RPC configured means no HOLDERS_RPC call");
  if (prevRpc === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpc;

  // --------------------------------------------------------------------------
  // sol-token-pairs: computed rows, none of the index's own figures
  // --------------------------------------------------------------------------
  stub((url) => url === `https://api.dexscreener.com/token-pairs/v1/solana/${JUP}`
    ? Promise.resolve(jsonRes([DS_PAIR({ pairAddress: "small", liquidity: { usd: 100 }, priceUsd: "1042.47" }), DS_PAIR(), DS_PAIR({ chainId: "ethereum", pairAddress: "eth" })]))
    : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-pairs")({ mint: JUP, limit: 5 });
  ok(r.totalPairs === 2 && r.pairs[0].pairAddress === "EoFt" && r.pairs[1].pairAddress === "small", "pairs: solana-only, deepest first");
  const p0 = r.pairs[0];
  ok(indexFiguresIn(r).length === 0, `pairs: no figure of the pair index is answered at any depth (found: ${indexFiguresIn(r).join(", ") || "none"})`);
  ok(!/992\.83|71508214|149471020|6949791664855/.test(JSON.stringify(r)), "pairs: the index's price, liquidity, volume and FDV values are nowhere in the answer");
  ok(p0.liquidityRank === 1 && r.pairs[1].liquidityRank === 2 && p0.liquiditySharePct === 100 && r.pairs[1].liquiditySharePct === 0, `pairs: rank by depth and share of the token's liquidity (${p0.liquiditySharePct}, ${r.pairs[1].liquiditySharePct})`);
  ok(p0.priceDeviationPct === 0 && r.pairs[1].priceDeviationPct === 5, `pairs: each pair's price against the liquidity-weighted median across the token's pairs (${p0.priceDeviationPct}, ${r.pairs[1].priceDeviationPct})`);
  ok(JSON.stringify(p0.momentum) === '{"m5":"flat","h1":"flat","h6":"flat","h24":"down"}', `pairs: momentum bands per window (${JSON.stringify(p0.momentum)})`);
  ok(p0.flow.buyShare24h === 0.49 && p0.flow.buyShare1h === 0.35 && p0.flow.buyShare5m === 0.29 && p0.flow.volumeTrend === "fading", `pairs: buy shares per window and the volume trend (${JSON.stringify(p0.flow)})`);
  ok(p0.ageHours > 35 && p0.ageHours < 37 && typeof p0.pairCreatedAt === "string", "pairs: age in hours from pairCreatedAt");
  ok(p0.hasProfile === true && p0.labels[0] === "DLMM" && p0.quote.symbol === "MET", "pairs: profile flag, labels, quote");
  ok(r.totals.liquidityBand === "deep" && r.totals.turnover24h === 4.18 && r.totals.buyShare24h === 0.49 && Object.keys(r.totals).length === 3, `pairs: totals are a band and two ratios (${JSON.stringify(r.totals)})`);
  // Computed signals: bands, buy share, turnover and flags per pair; where the
  // token's liquidity sits across pairs.
  ok(p0.signals.liquidityBand === "deep" && p0.signals.age === "young" && p0.signals.buyShare24h === 0.49 && p0.signals.turnover24h === 2.09 && p0.signals.flags.length === 0, `pairs: the deep pair reads deep, young, balanced, no flags (${JSON.stringify(p0.signals)})`);
  ok(r.pairs[1].signals.liquidityBand === "dust" && r.pairs[1].signals.flags.includes("dust-liquidity") && r.pairs[1].signals.flags.includes("high-turnover"), `pairs: a $100 pool with that volume reads dust and high turnover (${JSON.stringify(r.pairs[1].signals)})`);
  ok(r.analysis.dexCount === 1 && r.analysis.topPairSharePct === 100 && r.analysis.concentration === 1 && r.analysis.deepPairs === 1 && r.analysis.flaggedPairs["dust-liquidity"] === 1, `pairs: analysis names where the liquidity sits (${JSON.stringify(r.analysis)})`);
  {
    // A single priced pair has no median to deviate from; a pair with no
    // figures reads null, never a band.
    const one = __test.computedPairs([__test.shapePair(DS_PAIR())]);
    ok(one[0].priceDeviationPct === null && one[0].liquiditySharePct === 100, "computed rows: one priced pair has no deviation");
    const bare = __test.computedPairs([__test.shapePair({ chainId: "solana", pairAddress: "bare", baseToken: { address: JUP } })])[0];
    ok(bare.momentum.h24 === null && bare.flow.buyShare24h === null && bare.flow.volumeTrend === null && bare.liquiditySharePct === null, "computed rows: unknown figures read null, never a band");
    ok(JSON.stringify(__test.pairTotals([])) === '{"liquidityBand":null,"turnover24h":null,"buyShare24h":null}', "totals: no pairs, no bands");
    const ex = SOLANA_INTEL_TOOLS.find((t) => t.slug === "sol-token-pairs").discovery.output.example;
    ok(indexFiguresIn(ex).length === 0 && JSON.stringify(Object.keys(ex.pairs[0])) === JSON.stringify(Object.keys(p0)), `pairs: the published example has the answer's row keys and none of the index's figures (${indexFiguresIn(ex).join(", ") || "none"})`);
  }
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
  ok(r.pairs[0].liquidityRank === 2 && r.pairs[1].liquidityRank === 1, "search: the depth rank says which row is deeper while the order stays the index's");
  ok(indexFiguresIn(r).length === 0, `search: no figure of the pair index is answered (found: ${indexFiguresIn(r).join(", ") || "none"})`);
  ok(r.pairs.every((x) => x.signals && Array.isArray(x.signals.flags)) && r.analysis && r.analysis.tickerMints === 0, `search: rows carry signals; a query that is not a ticker names no ticker mint (${JSON.stringify(r.analysis)})`);
  ok(r.query === "JUP token" && r.source === "dexscreener", "search: echoes query + source");
  // Two mints answer to one ticker: the thinner one's rows are marked.
  stub((url) => ((u) => u.host === "api.dexscreener.com" && u.pathname === "/latest/dex/search" && u.searchParams.get("q") === "JUP")(new URL(url))
    ? Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: [DS_PAIR({ pairAddress: "fake", baseToken: { address: "FakeJup111", name: "Jupiter", symbol: "JUP" }, liquidity: { usd: 5000 } }), DS_PAIR({ pairAddress: "real" })] }))
    : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-search")({ query: "JUP" });
  ok(r.analysis.tickerMints === 2 && r.analysis.deepestTickerMint === JUP && r.pairs[0].signals.tickerShadow === true && r.pairs[1].signals.tickerShadow === false, `search: a copied ticker on a thinner pool is a tickerShadow (${JSON.stringify(r.analysis)})`);
  ok(r.analysis.deepestTickerSharePct === 100 && r.analysis.deepestTickerLiquidityBand === "deep" && !("deepestTickerLiquidityUsd" in r.analysis), `search: the deepest ticker mint's share and band, not its liquidity figure (${JSON.stringify(r.analysis)})`);
  stub(() => Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: [] })));
  r = await h("sol-token-search")({ query: "zzzz" });
  ok(r.totalSolanaPairs === 0 && r.pairs.length === 0, "search: no match -> empty list, not an error");
  ok(r.fallback.ran === true && r.fallback.status === "nothing-found" && r.complete === true && calls.length === 3, `search: an empty fallback that answered is a complete empty answer after the first search and two more forms (${calls.length} reads)`);

  // A matching Solana row in the search: no fallback read at all.
  stub((url) => ((u) => u.host === "api.dexscreener.com" && u.pathname === "/latest/dex/search" && u.searchParams.get("q") === "JUP")(new URL(url))
    ? Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: [DS_PAIR({ pairAddress: "a" }), DS_PAIR({ pairAddress: "b" }), DS_PAIR({ pairAddress: "c" })] }))
    : Promise.reject(new Error("bad url " + url)));
  r = await h("sol-token-search")({ query: "JUP", limit: 2 });
  ok(calls.length === 1 && r.fallback.ran === false && r.fallback.status === "not-needed", `search: Solana hits -> one read, no fallback (${calls.length} call(s))`);
  ok(!("credit" in r), "search: the answer carries no credit line (no source it reads asks for one)");
  ok(r.returned === 2 && r.matched === 3 && r.complete === false && r.truncated === true && r.totalSolanaPairs === 3, "search: partial fields count the limit cut");
  ok(/relevance order/.test(r.note), "search: relevance-order note when no fallback ran");

  // The ticker is busy on other chains: the first search holds no matching
  // Solana pair, so the same index is asked again in the forms a Solana
  // ticker is listed under. No other source is read.
  {
    const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
    const KWIF = "6Rwcmkz9yiYVM5EzyMcr4JsQPGEAWhcUvLvfBperYnUt";
    const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
    const base = (addr, symbol, name) => ({ baseToken: { address: addr, symbol, name }, quoteToken: { address: SOL, name: "Wrapped SOL", symbol: "SOL" } });
    const OTHER_CHAINS = [DS_PAIR({ chainId: "robinhood", pairAddress: "rh", ...base("0xrh", "WIF", "dogwifhat") }), DS_PAIR({ chainId: "ethereum", pairAddress: "eth", ...base("0xeth", "WIF", "WIF") })];
    const CASHTAG = [DS_PAIR({ pairAddress: "w1", liquidity: { usd: 100 }, ...base(WIF, "$WIF", "dogwifhat") }), DS_PAIR({ pairAddress: "w2", liquidity: { usd: 5000 }, ...base(WIF, "$WIF", "dogwifhat") }), DS_PAIR({ pairAddress: "k1", liquidity: { usd: 9e9 }, ...base(KWIF, "KWIF", "Kitten Wif Hat") }), DS_PAIR({ pairAddress: "x1", ...base(BONK, "wif", "another wif") }), DS_PAIR({ chainId: "bsc", pairAddress: "b1", ...base("0xb", "WIF", "WIF") })];
    const qOf = (url) => new URL(url).searchParams.get("q");
    const route = ({ first = OTHER_CHAINS, cashtag = () => Promise.resolve(jsonRes({ pairs: CASHTAG })), vsSol = () => Promise.resolve(jsonRes({ pairs: [] })), byMint = () => Promise.resolve(jsonRes([])) } = {}) => (url) => {
      if (urlMatches(url, "api.dexscreener.com", "/token-pairs/v1/solana/")) return byMint(url);
      if (!urlMatches(url, "api.dexscreener.com", "/latest/dex/search")) return Promise.reject(new Error("bad url " + url));
      const q = qOf(url);
      if (q.startsWith("$")) return cashtag(url);
      if (/ SOL$/.test(q)) return vsSol(url);
      return Promise.resolve(jsonRes({ schemaVersion: "1.0.0", pairs: first }));
    };
    stub(route());
    r = await h("sol-token-search")({ query: "wif", limit: 10 });
    const order = r.pairs.map((p) => p.pairAddress).join(",");
    ok(order === "w2,w1,x1", `search fallback: the first mint's pairs by depth, then the next mint's; a pair whose ticker is another word is left out (got ${order})`);
    ok(calls.length === 2 && qOf(calls[1].url) === "$wif" && calls.every((c) => isHost(c.url, "api.dexscreener.com")), `search fallback: one more read, the cashtag form, to the same index (${calls.map((c) => qOf(c.url)).join(" | ")})`);
    ok(r.fallback.ran === true && r.fallback.why === "no-solana-pairs" && r.fallback.status === "found" && r.fallback.mints.map((m) => m.mint).join(",") === [WIF, BONK].join(",") && r.fallback.mints[0].symbol === "$WIF", `search fallback: says why it ran and lists the mints found (${JSON.stringify(r.fallback).slice(0, 160)})`);
    ok(r.totalSolanaPairs === 3 && r.complete === true && /asked again/.test(r.note) && r.source === "dexscreener" && !("credit" in r), "search fallback: a complete answer from the one index, with the note that explains the order");
    ok(indexFiguresIn(r).length === 0, "search fallback: no figure of the pair index is answered");

    // The cashtag form finds nothing: the ticker against SOL is tried, and
    // that is the last read.
    stub(route({ cashtag: () => Promise.resolve(jsonRes({ pairs: [] })), vsSol: () => Promise.resolve(jsonRes({ pairs: CASHTAG })) }));
    r = await h("sol-token-search")({ query: "wif" });
    ok(calls.length === 3 && qOf(calls[2].url) === "wif SOL" && r.fallback.status === "found" && r.pairs.length === 3, `search fallback: the second form is tried when the first finds nothing (${calls.length} reads)`);

    // Solana rows that do not match the query: they follow the mints' pairs.
    stub(route({ first: [...OTHER_CHAINS, DS_PAIR({ pairAddress: "d1", ...base(BONK, "DOGE", "not it") })] }));
    r = await h("sol-token-search")({ query: "WIF", limit: 30 });
    ok(r.pairs.map((p) => p.pairAddress).join(",") === "w2,w1,x1,d1" && r.fallback.why === "no-matching-solana-pairs", `search fallback: unmatched first-search rows after the mints' pairs (got ${r.pairs.map((p) => p.pairAddress).join(",")})`);

    // A mint address nothing matched is read by its pairs, in one read.
    stub(route({ first: [], byMint: () => Promise.resolve(jsonRes([DS_PAIR({ pairAddress: "m1", ...base(WIF, "$WIF", "dogwifhat") })])) }));
    r = await h("sol-token-search")({ query: WIF });
    ok(calls.length === 2 && calls[1].url === `https://api.dexscreener.com/token-pairs/v1/solana/${WIF}` && r.pairs.length === 1 && r.fallback.mints[0].mint === WIF, "search fallback: a mint address is read by its pairs");

    // Matching is folded: "$WIF" answers "wif", a word of the query counts.
    ok(__test.pairMatchesQuery({ base: { symbol: "$WIF", name: "dogwifhat" } }, "wif") && __test.pairMatchesQuery({ base: { symbol: "WIF" } }, "WIF/SOL") && __test.pairMatchesQuery({ base: { address: WIF } }, WIF) && !__test.pairMatchesQuery({ base: { symbol: "KWIF", name: "Kitten Wif Hat" } }, "wif"), "search: query match folds case and punctuation, and reads a mint address");

    // A fallback read fails with Solana rows in hand: answer them, flagged.
    stub(route({ first: [DS_PAIR({ pairAddress: "d1", ...base(BONK, "DOGE", "not it") })], cashtag: () => Promise.resolve(textRes("x", 500)) }));
    r = await h("sol-token-search")({ query: "wif" });
    ok(r.pairs.length === 1 && r.pairs[0].pairAddress === "d1" && r.fallback.status === "unavailable" && r.fallback.unavailable.upstream === "DexScreener" && r.fallback.unavailable.reason === "upstream-error", `search fallback: a failed read -> the search's rows, fallback marked unavailable (${JSON.stringify(r.fallback.unavailable)})`);
    ok(r.complete === false && r.truncated === true && /relevance order/.test(r.note), "search fallback: an unavailable fallback is never a complete answer");

    // Nothing found and a fallback read did not answer: a 5xx, never a hollow 200.
    stub(route({ cashtag: () => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })) }));
    try { await h("sol-token-search")({ query: "wif" }); ok(false, "search fallback: a deadline with no rows resolved"); }
    catch (e) { ok(e.statusCode === 503 && /^DexScreener did not answer the pair search read/.test(e.message), `search fallback: a deadline with no rows -> 503 (got ${e.statusCode} "${e.message}")`); }
    stub(route({ cashtag: () => Promise.resolve(textRes("x", 500)) }));
    await throws(h("sol-token-search")({ query: "wif" }), 502, "search fallback: a 500 with no rows -> 502");
    stub(route({ cashtag: () => Promise.resolve(jsonRes({ error: "bad" }, 400)) }));
    try { await h("sol-token-search")({ query: "wif" }); ok(false, "search fallback: a 4xx with no rows resolved"); }
    catch (e) { ok(e.statusCode === 503 && e.attribution === "upstream" && /read answered with a refusal \(HTTP 4xx\) instead of results/.test(e.message) && !/did not answer/.test(e.message), `search fallback: a 4xx with no rows is a 503 attributed upstream, not a 422 blaming the query (got ${e.statusCode} ${e.attribution} "${e.message}")`); }
    // The call's budget runs out during the first search, before a fallback
    // read is sent: no request left, so the 503 is ours (budget-spent).
    {
      const realNow = Date.now;
      let more = 0;
      const routed = route({ cashtag: () => { more++; return Promise.resolve(jsonRes({ pairs: CASHTAG })); } });
      stub((url) => {
        // The first search is answered at the very end of the call's budget.
        if (!qOf(url).startsWith("$")) { const t = realNow(); Date.now = () => t + __test.DEADLINES.HANDLER_BUDGET_MS; }
        return routed(url);
      });
      try { await h("sol-token-search")({ query: "wif" }); ok(false, "search fallback: spent budget with no rows resolved"); }
      catch (e) { ok(e.statusCode === 503 && e.attribution === "ours" && e.hint === "budget-spent" && more === 0 && /^Solana token search found no pairs\. No DexScreener pair search read was sent: our \d+ s limit for this call was used up/.test(e.message), `search fallback: a spent budget is our 503 and sends no read (got ${e.statusCode} ${e.attribution} ${e.hint} "${e.message}")`); }
      finally { Date.now = realNow; }
    }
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
  ok(r.boosts.length === 2 && r.boosts[0].mint === PUMP && r.boosts[0].boostRank === 1 && r.boosts[1].boostRank === 2, "trending: boosts solana-only, ranked by spend");
  ok(indexFiguresIn(r).length === 0 && !("description" in r.boosts[0]) && !("links" in r.boosts[0]) && !("description" in r.profiles[0]) && !/cats have arrived|catszn/.test(JSON.stringify(r)), `trending: no boost amount, description text or link list is answered (found: ${indexFiguresIn(r).join(", ") || "none"})`);
  ok(r.profiles.length === 1 && r.profiles[0].mint === "AiRG" && r.profiles[0].communityTakeover === true, "trending: profiles solana-only, cto flag");
  ok(r.counts.boostsSolana === 2 && r.counts.boostsAll === 3 && r.counts.profilesSolana === 1 && r.counts.profilesAll === 2, "trending: counts");
  ok(r.boosts[0].boostSharePct === 83.3 && r.boosts[1].boostSharePct === 16.7 && r.boosts[0].boostBand === "heavy" && r.analysis.top5BoostSharePct === 100, `trending: boost shares and bands over the Solana spend (${r.boosts.map((b) => b.boostSharePct)}, ${JSON.stringify(r.analysis)})`);
  ok(r.boosts[0].linkCount === 2 && r.boosts[0].hasWebsite === true && r.boosts[0].hasSocials === true && r.profiles[0].hasWebsite === false && r.profiles[0].hasSocials === true, "trending: link completeness per row");
  ok(r.analysis.communityTakeovers === 1 && Array.isArray(r.analysis.boostedAndNewlyProfiled) && r.analysis.boostedAndNewlyProfiled.length === 0 && r.profiles[0].alsoBoosted === false, "trending: takeovers and the boosted-and-profiled overlap");
  {
    const ex = SOLANA_INTEL_TOOLS.find((t) => t.slug === "sol-trending").discovery.output.example;
    ok(indexFiguresIn(ex).length === 0 && Object.keys(ex.boosts[0]).every((k) => k in r.boosts[0]) && Object.keys(ex.profiles[0]).every((k) => k in r.profiles[0]), "trending: every key of the published example's rows is in the answer's rows");
  }
  stub((url) => url.endsWith("/token-boosts/top/v1") ? Promise.resolve(jsonRes(DS_BOOSTS)) : Promise.reject(new Error("profiles must not be fetched: " + url)));
  r = await h("sol-trending")({ list: "boosts", limit: 1 });
  ok(calls.length === 1 && r.boosts.length === 1 && r.profiles === null, "trending: list=boosts fetches one endpoint, profiles null");
  // --------------------------------------------------------------------------
  // sol-price: the pair index names the pools; the price is computed from the
  // pool accounts read on chain
  // --------------------------------------------------------------------------
  {
    const prevRpc = process.env.SOLANA_RPC_URL;
    process.env.SOLANA_RPC_URL = RPC;
    const UNLISTED = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
    // The index's own prices (93.7085, 0.2035, 0.0071) differ from what the
    // pools hold on chain (100, 0.2, 0.005): the answer must carry the latter.
    const INDEX = [
      PRICE_PAIR("sol-deep", SOL, USDC, 93.7085, 93.7, 48_000_000, 3.93),
      PRICE_PAIR("sol-thin", SOL, USDC, 95, 95, 1_000, 9),
      PRICE_PAIR("jup-sol", JUP, SOL, 0.2035, 0.00217, 3_000_000, -2.4),
      PRICE_PAIR("pump-cp", PUMP, USDC, 0.0071, 0.0071, 20_000, 31),
      PRICE_PAIR("sol-deep-dup", SOL, USDC, 93.7085, 93.7, 48_000_000, 3.93, "bsc"),
    ];
    // SOL at 100 USDC: one raw unit of SOL (9 decimals) in raw USDC (6) is 0.1.
    const SOL_AT_100 = SQRT_POOL(SOL, USDC, 0.1);
    const CHAIN = {
      [SOL_USD_POOL]: SOL_AT_100,
      "sol-deep": SOL_AT_100,
      "sol-thin": SQRT_POOL(SOL, USDC, 0.095),
      // JUP (6 decimals) at 0.002 SOL (9): one raw JUP is 2 raw SOL.
      "jup-sol": SQRT_POOL(JUP, SOL, 2),
      "pump-cp": VAULT_POOL(PUMP, USDC, VAULT_A, VAULT_B),
      // 1,000,000 PUMP against 5,000 USDC: 0.005 USDC each, 10,000 USD deep.
      [VAULT_A]: TOKEN_ACCOUNT(1_000_000n * 10n ** 6n),
      [VAULT_B]: TOKEN_ACCOUNT(5_000n * 10n ** 6n),
      [JUP]: MINT_BYTES(6), [PUMP]: MINT_BYTES(6), [UNLISTED]: MINT_BYTES(5),
    };
    const priceStub = (index, chain) => (url, opts) => {
      if (url === RPC || isHost(url, PUBLIC_LANE_HOST)) return typeof chain === "function" ? chain(url, opts) : rpcAnswer(opts, { accounts: chain });
      // The listing always has SOL: the control a price with no pool is judged beside.
      const listed = !index.length && url.endsWith(`/solana/${SOL}`) ? [PRICE_PAIR("sol-deep", SOL, USDC, 1, 1, 5, 0)] : index;
      return urlMatches(url, "api.dexscreener.com", "/tokens/v1/solana/") ? Promise.resolve(jsonRes(listed)) : Promise.reject(new Error("bad url " + url));
    };
    stub(priceStub(INDEX, CHAIN));
    r = await h("sol-price")({ mints: [SOL, JUP, PUMP, JUP, USDC, UNLISTED] });
    const near = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-9;
    ok(r.count === 4 && r.missing.length === 1 && r.missing[0] === UNLISTED && /no pool/.test(r.missingWhy[UNLISTED]), `price: duplicates collapsed, an unlisted mint under missing with why (${JSON.stringify(r.missingWhy)})`);
    ok(near(r.prices[SOL].priceUsd, 100) && near(r.prices[JUP].priceUsd, 0.2) && near(r.prices[PUMP].priceUsd, 0.005), `price: each price is the pool's own, computed on chain, not the index's figure (${r.prices[SOL].priceUsd}, ${r.prices[JUP].priceUsd}, ${r.prices[PUMP].priceUsd})`);
    ok(!/93\.7085|0\.2035|0\.0071|48000000/.test(JSON.stringify(r)), "price: the index's own price, liquidity and change figures are nowhere in the answer");
    ok(r.prices[SOL].pool === "sol-deep" && r.prices[SOL].quote === "USDC" && r.priceFrom[SOL] === "pool-sqrt-price", "price: the deepest listed pool is the one read, and the answer names it and the method");
    ok(r.prices[JUP].quote === "SOL" && r.prices[JUP].decimals === 6 && r.prices[JUP].blockId === 440919037, "price: a SOL-quoted pool is converted with the SOL reference pool; decimals and the slot come from the chain");
    ok(r.priceFrom[PUMP] === "pool-vault-balances" && r.prices[PUMP].liquidityUsd === 10000 && r.prices[SOL].liquidityUsd === null, `price: depth is computed from two vault balances, and null for a concentrated pool (${r.prices[PUMP].liquidityUsd})`);
    ok(near(r.prices[USDC].priceUsd, 1) && r.prices[USDC].quote === "SOL", `price: a mint listed only as a quote token is priced through its pool (${r.prices[USDC].priceUsd})`);
    ok(Object.values(r.prices).every((p) => p.priceChange24hPct === null) && typeof r.nullReasons.priceChange24hPct === "string" && typeof r.nullReasons.liquidityUsd === "string", "price: the 24h change is null with its reason");
    ok(r.prices[SOL].liquidityBand === "deep" && r.prices[SOL].momentum24h === "up" && r.prices[PUMP].liquidityBand === "thin" && r.prices[PUMP].momentum24h === "up-strong" && r.prices[JUP].momentum24h === "flat", "price: depth and 24h momentum are bands computed from the index");
    ok(JSON.stringify(r.source) === '["solana-rpc","dexscreener"]' && /1 USD/.test(r.note), "price: the answer names both reads and the dollar-stablecoin assumption");
    {
      const rc = rpcCalls();
      const dex = calls.filter((c) => isHost(c.url, "api.dexscreener.com"));
      ok(dex.length === 1 && dex[0].url === `https://api.dexscreener.com/tokens/v1/solana/${SOL},${JUP},${PUMP},${USDC},${UNLISTED}`, "price: one pair read for the batch");
      ok(rc.length === 2 && rc.every((b) => b.method === "getMultipleAccounts" && b.params[1].encoding === "base64") && rc[0].params[0][0] === SOL_USD_POOL && rc[0].params[0].includes("jup-sol") && rc[1].params[0].join(",") === [VAULT_A, VAULT_B].join(","), `price: two bounded chain stages, the pools then the vaults (${rc.map((b) => b.params[0].length).join(" + ")} accounts)`);
      const ex = SOLANA_INTEL_TOOLS.find((t) => t.slug === "sol-price").discovery.output.example;
      ok(Object.keys(ex.prices[JUP]).every((k) => k in r.prices[SOL]) && Object.keys(r).every((k) => k in ex || k === "untrustedContent" || k === "note" || k === "nullReasons" || k === "missingWhy"), "price: the published example has the answer's keys (the two prose fields aside, which the 402's byte budget leaves to the answer)");
      ok(["priceUsd", "priceChange24hPct", "liquidityUsd", "decimals", "blockId"].every((k) => k in r.prices[SOL]), "price: every field the answer had before is still there");
    }
    // A pool whose program is not decoded: the next listed pool prices it; with
    // none left the mint is missing, with why.
    stub(priceStub(INDEX, { ...CHAIN, "sol-deep": { owner: "UnknownProgram1111111111111111111111111111", data: b64(new Uint8Array(700)) } }));
    r = await h("sol-price")({ mints: [SOL] });
    ok(near(r.prices[SOL].priceUsd, 95) && r.prices[SOL].pool === "sol-thin", `price: an undecodable pool falls to the next listed one (${r.prices[SOL]?.priceUsd})`);
    stub(priceStub([PRICE_PAIR("odd", PUMP, USDC, 1, 1, 5, 0)], { odd: { owner: "UnknownProgram1111111111111111111111111111", data: b64(new Uint8Array(700)) }, [PUMP]: MINT_BYTES(6) }));
    r = await h("sol-price")({ mints: [PUMP] });
    ok(r.count === 0 && r.missing[0] === PUMP && /not one this server decodes/.test(r.missingWhy[PUMP]), `price: no decodable pool -> missing with why (${r.missingWhy[PUMP]})`);
    // A pool quoted in a token with no USD reference here is not priced.
    stub(priceStub([PRICE_PAIR("exotic", PUMP, JUP, 1, 1, 5, 0)], {}));
    r = await h("sol-price")({ mints: [PUMP] });
    ok(r.count === 0 && /SOL or a dollar stablecoin/.test(r.missingWhy[PUMP]) && rpcCalls().length === 0, "price: a pool against a token with no USD reference is not read and not priced");
    // The chain lane not answering at all is a 503 (never charged), never a
    // 200 whose prices are all missing.
    stub(priceStub(INDEX, () => Promise.resolve(textRes("x", 500))));
    await throws(h("sol-price")({ mints: [SOL, JUP] }), 503, "price: the chain lane down -> 503, not a hollow 200");
    // The vault read failing leaves that mint missing with why; the others land.
    stub(priceStub(INDEX, (url, opts) => (JSON.parse(opts.body).params[0][0] === VAULT_A ? Promise.resolve(textRes("x", 500)) : rpcAnswer(opts, { accounts: CHAIN }))));
    r = await h("sol-price")({ mints: [SOL, PUMP] });
    ok(near(r.prices[SOL].priceUsd, 100) && r.missing[0] === PUMP && /vault balances were not read/.test(r.missingWhy[PUMP]), `price: a failed vault read costs only the mints that needed it (${JSON.stringify(r.missingWhy)})`);
    // With no RPC configured the public lane is read, ten accounts a call.
    delete process.env.SOLANA_RPC_URL;
    stub(priceStub(INDEX, CHAIN));
    r = await h("sol-price")({ mints: `${SOL},${JUP},${PUMP}` });
    ok(near(r.prices[JUP].priceUsd, 0.2) && calls.filter((c) => isHost(c.url, PUBLIC_LANE_HOST)).length === 2 && !calls.some((c) => isHost(c.url, "rpc.test.invalid")) && rpcCalls().every((b) => b.params[0].length <= 10), "price: comma-string input; with no RPC configured the public lane is read, at most ten accounts a call");
    process.env.SOLANA_RPC_URL = RPC;
    // Past the pair index's 30 addresses a request, the batch is read in two.
    const many = Array.from({ length: 31 }, (_, k) => `${"So1".padEnd(42, "1")}${B58[k]}`);
    stub(priceStub([], {}));
    r = await h("sol-price")({ mints: many });
    ok(calls.filter((c) => isHost(c.url, "api.dexscreener.com")).length === 3 && r.missing.length === 31 && rpcCalls().length === 0, `price: ${many.length} mints are read in two pair requests and one for SOL beside them, and no pool means no chain read`);
    if (prevRpc === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpc;
    // A listing with no pool for SOL either says nothing about a mint: an outage.
    stub((url) => (urlMatches(url, "api.dexscreener.com", "/tokens/v1/solana/") ? Promise.resolve(jsonRes([])) : Promise.reject(new Error("bad url " + url))));
    await throws(h("sol-price")({ mints: [USDC] }), 503, "price: an empty listing is an outage, never \"no price\"");
    // The planning and pricing rules, offline.
    const plan = pricePoolsOf(SOL, INDEX.filter((p) => p.chainId === "solana"));
    ok(plan.pairs === 3 && plan.candidates.map((c) => c.pool).join(",") === "sol-deep,sol-thin" && pricePoolsOf(UNLISTED, INDEX).pairs === 0, `pricePoolsOf: the two deepest pools with a USD reference, each pair once (${plan.candidates.map((c) => c.pool).join(",")})`);
    const ctx = { pools: new Map([["p", decodePool(WHIRL, Buffer.from(SQRT_POOL(JUP, SOL, 2).data[0], "base64"))]]), decimals: new Map([[JUP, 6], [SOL, 9]]), balances: new Map(), solUsd: null, unread: new Map() };
    ok(/SOL reference pool/.test(chainPriceOf(JUP, [{ pool: "p", other: SOL }], ctx).why) && near(chainPriceOf(JUP, [{ pool: "p", other: SOL }], { ...ctx, solUsd: 50 }).priceUsd, 0.1), "chainPriceOf: a SOL-quoted pool needs the SOL reference, and uses it");
    ok(/does not hold this mint/.test(chainPriceOf(PUMP, [{ pool: "p", other: SOL }], { ...ctx, solUsd: 50 }).why), "chainPriceOf: a pool account that does not hold the mint never prices it");
  }

  // --------------------------------------------------------------------------
  // Pool, mint and metadata layouts (src/tools/solana-pool-price.js)
  // --------------------------------------------------------------------------
  {
    const bytes = (acct) => new Uint8Array(Buffer.from(acct.data[0], "base64"));
    ok(base58Of(b58bytes(JUP)) === JUP && base58Of(b58bytes(SOL)) === SOL && base58Of(new Uint8Array(32)) === "1".repeat(32), "base58: 32 bytes round-trip, leading zero bytes included");
    const sq = decodePool(WHIRL, bytes(SQRT_POOL(JUP, SOL, 2)));
    ok(sq.kind === "sqrt" && sq.mintA === JUP && sq.mintB === SOL && Math.abs(poolPriceAinB(sq, 6, 9) - 0.002) < 1e-12, "decodePool: a concentrated pool's mints and square-root price");
    // Two programs share one concentrated layout: each decodes to the same pool.
    const sharedLayout = new Uint8Array(1544);
    sharedLayout.set(b58bytes(SOL), 73); sharedLayout.set(b58bytes(USDC), 105); sharedLayout[261] = 1; // sqrt price 2^64
    for (const program of ["CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", "HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq"]) {
      const p = decodePool(program, sharedLayout);
      ok(p?.kind === "sqrt" && p.mintA === SOL && p.mintB === USDC && p.sqrtPriceX64 === 2n ** 64n, `decodePool reads a concentrated pool of program ${program.slice(0, 6)}`);
    }
    const vp = decodePool(CPMM, bytes(VAULT_POOL(PUMP, USDC, VAULT_A, VAULT_B)));
    ok(vp.kind === "vaults" && vp.vaultA === VAULT_A && vp.vaultB === VAULT_B && poolPriceAinB(vp, 6, 6, new Map([[VAULT_A, 200n], [VAULT_B, 50n]])) === 0.25 && poolPriceAinB(vp, 6, 6, new Map()) === null && poolPriceAinB(vp, 6, 6, new Map([[VAULT_A, 0n], [VAULT_B, 50n]])) === null, "decodePool: a constant-product pool's vaults; the price is the balance ratio, null without balances or with an empty side");
    ok(poolPriceAinB({ kind: "bins", activeId: 100, binStep: 25 }, 6, 6) === Number((1.0025 ** 100).toPrecision(10)) && poolPriceAinB(sq, null, 9) === null, "poolPriceAinB: a bin pool's active bin; no price without decimals");
    ok(decodePool("UnknownProgram1111111111111111111111111111", bytes(SQRT_POOL(JUP, SOL, 2))) === null && decodePool(WHIRL, new Uint8Array(100)) === null && decodePool(WHIRL, "not bytes") === null, "decodePool: an unlisted program, short bytes or a non-buffer decode to null");
    ok(POOL_PROGRAMS[WHIRL] && Object.keys(POOL_PROGRAMS).length === 7 && Object.keys(POOL_PROGRAMS).every((k) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(k)), "POOL_PROGRAMS: seven pool programs, each a base58 address");
    ok(decodeMint(bytes(MINT_BYTES(9))).decimals === 9 && decodeMint(bytes(MINT_BYTES(9))).mintAuthority === null && decodeMint(new Uint8Array(82)) === null, "decodeMint: decimals and a revoked authority; an uninitialized account is not a mint");
    const md = decodeTokenMetadata(bytes(METADATA(JUP, "Jupiter", "JUP")));
    ok(md.mint === JUP && md.name === "Jupiter" && md.symbol === "JUP" && decodeTokenMetadata(new Uint8Array(10)) === null, "decodeTokenMetadata: the mint, name and symbol, padding stripped");
    ok(tokenAccountAmount(bytes(TOKEN_ACCOUNT(12345n))) === 12345n && tokenAccountAmount(new Uint8Array(10)) === null, "tokenAccountAmount: the raw balance");
  }
  // --------------------------------------------------------------------------
  // Upstream error mapping (every class, no body relayed)
  // --------------------------------------------------------------------------
  const SECRET_BODY = "UPSTREAM-SECRET-DETAIL-xyz";
  stub(() => Promise.resolve(textRes(SECRET_BODY, 429)));
  await throws(h("sol-token-safety")({ mint: JUP }), 503, "429 -> 503");
  {
    // The source's own refusal is attributed upstream (its status rides out,
    // and error tracking does not report it as an exception of ours).
    stub(() => Promise.resolve(textRes(SECRET_BODY, 429)));
    let e = null; try { await h("sol-token-pairs")({ mint: JUP }); } catch (x) { e = x; }
    ok(e?.statusCode === 503 && e.attribution === "upstream" && e.upstreamStatus === 429 && e.throttled === true, `a DexScreener 429 is attributed upstream with its status (${e?.statusCode} ${e?.attribution} ${e?.upstreamStatus})`);
    stub(() => Promise.resolve(textRes(SECRET_BODY, 500)));
    e = null; try { await h("sol-token-pairs")({ mint: JUP }); } catch (x) { e = x; }
    ok(e?.statusCode === 502 && e.attribution === "upstream" && e.upstreamStatus === 500, `an upstream 5xx is attributed upstream with its status (${e?.statusCode} ${e?.attribution})`);
  }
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
  await throws(h("sol-token-pairs")({ mint: JUP }), 502, "403 -> 502");
  stub(() => Promise.resolve(textRes("<html>cloudflare</html>", 200)));
  await throws(h("sol-token-search")({ query: "x" }), 502, "non-JSON 200 -> 502");
  // Deadline expiry (AbortSignal.timeout rejects with TimeoutError) is our own
  // limit passing, and a reset connection proves nothing about whose side
  // failed: each is a 503 naming the upstream and the step, attributed "ours"
  // or "unknown", never a 504 and never charged.
  stub(() => Promise.reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })));
  try { await h("sol-token-safety")({ mint: JUP }); ok(false, "deadline expiry resolved"); }
  catch (e) { ok(e.statusCode === 503 && e.attribution === "ours" && e.hint === "our-deadline" && /^RugCheck did not answer the report summary read within our \d+ s limit/.test(e.message), `deadline expiry -> 503 naming upstream and step, attributed to our own limit (got ${e.statusCode} "${e.message}")`); }
  stub(() => Promise.reject(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })));
  try { await h("sol-token-pairs")({ mint: JUP }); ok(false, "connection reset resolved"); }
  catch (e) { ok(e.statusCode === 503 && e.attribution === "unknown" && e.hint === "connect-failed" && /^DexScreener is unreachable from here \(token pairs read/.test(e.message), `connection reset -> 503 naming upstream and step, attribution unknown (got ${e.statusCode} ${e.attribution} "${e.message}")`); }
  // The summary failing fails the tool (no half answer billed as whole); the
  // chain legs failing never do: their fields are null with why.
  stub((url) => url.includes("rugcheck") ? Promise.resolve(textRes("x", 500)) : Promise.resolve(jsonRes({})));
  await throws(h("sol-token-safety")({ mint: JUP }), 502, "safety: the summary leg 500 -> whole call 502");

  // No upstream body text may reach the buyer on any error path.
  const errs = [];
  for (const [status, body] of [[429, SECRET_BODY], [500, SECRET_BODY], [400, JSON.stringify({ error: SECRET_BODY })], [418, SECRET_BODY]]) {
    stub(() => Promise.resolve(textRes(body, status)));
    try { await h("sol-token-safety")({ mint: JUP }); } catch (e) { errs.push(e.message); }
  }
  ok(errs.length === 4 && errs.every((m) => !m.includes(SECRET_BODY) && !m.includes("xyz")), "no upstream error body is relayed in any error message");

  // The timeout signal is an AbortSignal with a bounded deadline on every call.
  stub((url, opts) => { ok(opts.signal instanceof AbortSignal, "request carries an AbortSignal (timeout)"); return Promise.resolve(jsonRes([])); });
  await h("sol-price")({ mints: [SOL] }).catch(() => {});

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
    ok([D.RUGCHECK_REPORT_MS, D.RUGCHECK_SUMMARY_MS, D.READ_MS, D.DEXSCREENER_MS, D.RPC_MS].every((cap) => cap < D.HANDLER_BUDGET_MS) && D.RUGCHECK_REPORT_MS + D.RPC_FLOOR_MS <= D.HANDLER_BUDGET_MS,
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

// Credits: the report source on the three answers built on it and on their
// published examples; the catalog text is unchanged. No other source this kit
// reads asks for a credit line, and none is carried.
for (const slug of ["sol-token-safety", "sol-token-report", "sol-token-holders"]) {
  const t = SOLANA_INTEL_TOOLS.find((x) => x.slug === slug);
  ok(t.credit === RUGCHECK_ATTRIBUTION && !t.description.includes(RUGCHECK_ATTRIBUTION) && t.discovery.output.example.credit === RUGCHECK_ATTRIBUTION, `${slug}: answers and the published example carry the report source's credit, the catalog text is unchanged`);
}
for (const t of SOLANA_INTEL_TOOLS) ok(!t.attribution && (t.credit === undefined || t.credit === RUGCHECK_ATTRIBUTION), `${t.slug}: no attribution tail and no other credit`);
// The kit reads no token index: its source names no such host or helper.
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/tools/solana-intel-kit.js", import.meta.url), "utf8") + readFileSync(new URL("../src/tools/token-brief-kit.js", import.meta.url), "utf8");
  ok(!/jup\.ag|tokens\/v2\/search|tokenIndexLookup|x-api-key/i.test(src), "the Solana kits read no token index (no host, no lookup, no key header)");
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
