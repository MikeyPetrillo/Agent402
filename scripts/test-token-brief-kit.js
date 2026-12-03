// scripts/test-token-brief-kit.js
// Offline tests for src/tools/token-brief-kit.js. No network: globalThis.fetch
// is stubbed per case (same pattern as scripts/test-solana-intel-kit.js), and
// the ONE synthesis call is stubbed at the same seam (OPENROUTER_API_KEY is set
// to a dummy so fetchOpenRouter goes through the stub).
//
// Covers:
//   - catalog envelope (route, slug, price $9, schema, example)
//   - input validation: a bad mint 400s with ZERO egress
//   - the thin-evidence refusals: unresolvable mint (422), too few sources
//     answering (502), and a resolvable token with no market AND no holder
//     data (422) - none of them charged
//   - the assembled evidence/table/source shape and the deterministic buckets
//   - the synthesis prompt is GROUNDING-ONLY: every number in it traces to a
//     fetched fact, a failed probe is named as failed, and none of the kit's
//     own documentation-example numbers leak in
//   - upstream synthesis failures map to 502/503/504 and never relay the
//     upstream body
//   - probeTokenBrief() returns a stable fingerprint (volatile drift does not
//     move it, a bucket crossing does) and describeTokenChanges() reads it

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { urlMatches } from "./lib/url-host.js";
import { MINT_PARSED, MINT_BYTES, SQRT_POOL, rpcResult } from "./lib/solana-chain-fixtures.js";
// The chain lane this suite reads: a configured RPC, so the largest-accounts
// read is made too.
process.env.SOLANA_RPC_URL = "https://rpc.test.invalid/brief";
process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "test-key-not-real";

const { TOKEN_BRIEF_TOOLS, TOKEN_BRIEF_TIERS, probeTokenBrief, describeTokenChanges, normMint, TOP_HOLDERS_MEASURE, __test } =
  await import("../src/tools/token-brief-kit.js");
const { TOKEN_FACTS_NOTICE } = await import("../src/token-claims.js");
// The synthesis model follows the cost table in force (a table with its own
// row sends the newer model), so the expectation is read the same way.
const { reportSynthModel } = await import("../src/report-synth-model.js");

const realFetch = globalThis.fetch;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const handler = TOKEN_BRIEF_TOOLS[0].handler;

const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const SOL = "So11111111111111111111111111111111111111112";

const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body });
const errRes = (status, body = "<html>upstream secret leak marker SHOULD_NEVER_REACH_BUYER</html>") =>
  ({ ok: false, status, text: async () => body, json: async () => ({}) });

// ---------------------------------------------------------------------------
// Fixtures. Every number here is deliberately distinctive so the prompt-
// grounding assertion can trace what appears in the synthesis prompt.
// ---------------------------------------------------------------------------
const RC_REPORT = {
  mint: MINT, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", creator: "CREATORWALLET", creatorBalance: 1234,
  token: { mintAuthority: null, supply: 6862431164927844, decimals: 6, freezeAuthority: null },
  tokenMeta: { name: "Jupiter", symbol: "JUP", mutable: true, updateAuthority: "UPDATEAUTH61aq" },
  topHolders: [
    { address: "ACC1", owner: "WHALE1", pct: 31.25, uiAmount: 1700000000.1, insider: false },
    { address: "ACC2", owner: "POOLOWNER", pct: 18.5, uiAmount: 900000000, insider: false },
    { address: "ACC3", owner: "INSIDER3", pct: 7.75, uiAmount: 500000000, insider: true },
    ...Array.from({ length: 7 }, (_, k) => ({ address: `ACC${k + 4}`, owner: `OWNER${k + 4}`, pct: 1.5, uiAmount: 1000, insider: false })),
  ],
  knownAccounts: { POOLOWNER: { name: "Meteora DLMM Pool", type: "AMM" } },
  risks: [
    { name: "LP Vault unlocked", value: "15033 Hours ago", description: "LP Pool tokens in the vault are able to be reclaimed.", score: 1513300, level: "danger" },
    { name: "Mutable metadata", value: "", description: "Token metadata can be changed", score: 100, level: "warn" },
  ],
  score: 3550201, score_normalised: 97, rugged: false,
  lockers: { LOCK1: { type: "raydium_locker", owner: "LOCKOWNER", usdcLocked: 114.8, unlockDate: 1800000000 } },
  markets: [
    { pubkey: "POOLBIG", marketType: "meteoraDlmm", mintA: MINT, mintB: SOL, lp: { lpLockedPct: 50, lpLockedUSD: 600000, baseUSD: 725085.97, quoteUSD: 535643.17, holders: 42 } },
    { pubkey: "POOLSMALL", marketType: "orca", mintA: MINT, mintB: SOL, lp: { lpLockedPct: 0, lpLockedUSD: 0, baseUSD: 10, quoteUSD: 5, holders: 2 } },
  ],
  totalMarketLiquidity: 3585833.66, totalStableLiquidity: 900000, totalLPProviders: 173, totalHolders: 2873512,
  price: 0.20272365573711018, transferFee: { pct: 0, maxAmount: 0 },
  graphInsidersDetected: 3, detectedAt: "2024-05-29T00:40:51Z", launchpad: { name: "Pump.Fun" },
};
const RC_SUMMARY = {
  tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", score: 3550201, score_normalised: 97, lpLockedPct: 8.98,
  risks: RC_REPORT.risks,
};
// What the chain holds: the mint (authorities revoked, a supply of 10,000 raw
// units), its ten largest accounts (1,528 of them: 15.28%), the SOL reference
// pool (SOL at 100 USDC) and the pair's own pool (the token at 0.002027 SOL,
// so 0.2027 USD).
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_USD_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
const CHAIN = {
  mint: { supply: "10000" },
  largest: [{ address: "T0", amount: "1528", decimals: 6 }],
  pools: { [SOL_USD_POOL]: SQRT_POOL(SOL, USDC, 0.1), PAIR1: SQRT_POOL(MINT, SOL, 2.027) },
};
/** The RPC's answer for one request, from a CHAIN-shaped table. */
function chainAnswer(opts, chain = CHAIN) {
  const body = JSON.parse(opts.body);
  const parsed = body.params?.[1]?.encoding === "jsonParsed";
  return jsonRes(rpcResult(body, {
    largest: chain.largest,
    accounts: (k, idx) => (parsed ? (idx === 0 && chain.mint ? MINT_PARSED(chain.mint) : null) : chain.pools?.[k] ?? (k === MINT ? MINT_BYTES(6) : null)),
  }));
}
const DS_PAIRS = [
  { chainId: "solana", pairAddress: "PAIR1", dexId: "meteora", baseToken: { address: MINT, symbol: "JUP", name: "Jupiter" }, quoteToken: { address: SOL, symbol: "SOL" }, priceUsd: "0.2034", priceNative: "0.00217", liquidity: { usd: 71508214.54 }, fdv: 1395785031, marketCap: 675335464, volume: { m5: 257492.32, h1: 1424742.93, h6: 37797815.88, h24: 149471020.95 }, priceChange: { m5: 0.1, h1: -0.4, h6: -0.01, h24: -6.39 }, txns: { h24: { buys: 1180, sells: 1249 }, h1: { buys: 23, sells: 43 } }, pairCreatedAt: 1761624405000, info: { imageUrl: "x" }, url: "https://dexscreener.com/solana/pair1" },
];

const SYNTH_TEXT = "## Snapshot\nJupiter (JUP) is an SPL token [1].\n\nThis brief is evidence from public Solana data sources, not investment advice.";
const SYNTH_OK = { choices: [{ message: { content: SYNTH_TEXT } }], usage: { cost: 0.42 } };

// ---------------------------------------------------------------------------
// Stub plumbing
// ---------------------------------------------------------------------------
let calls = [];
let synthBodies = [];
const ALLOWED_HOSTS = new Set(["api.rugcheck.xyz", "api.dexscreener.com", "rpc.test.invalid", "openrouter.ai"]);

/** routes: { rcReport, rcSummary, dsPairs, synth } - each a function(url, opts)
 *  => response, or a plain value used as the JSON body; `chain`: a
 *  CHAIN-shaped table, or a function(url, opts) => response. */
function stub(routes = {}) {
  calls = []; synthBodies = [];
  const val = (r, dflt) => (r === undefined ? dflt : r);
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    calls.push(u);
    const host = new URL(u).host;
    if (!ALLOWED_HOSTS.has(host)) throw new Error(`unexpected host ${host}`);
    const pick = (r) => (typeof r === "function" ? r(u, opts) : jsonRes(r));
    if (host === "openrouter.ai") {
      synthBodies.push(JSON.parse(opts.body));
      return pick(val(routes.synth, SYNTH_OK));
    }
    if (host === "api.rugcheck.xyz") return u.endsWith("/summary") ? pick(val(routes.rcSummary, RC_SUMMARY)) : pick(val(routes.rcReport, RC_REPORT));
    if (host === "api.dexscreener.com") return pick(val(routes.dsPairs, DS_PAIRS));
    return typeof routes.chain === "function" ? routes.chain(u, opts) : chainAnswer(opts, routes.chain);
  };
}
const restore = () => { globalThis.fetch = realFetch; };

async function throws(p, status, label) {
  try { const r = await p; ok(false, `${label}: expected ${status}, resolved with ${JSON.stringify(r).slice(0, 80)}`); return null; }
  catch (e) { ok(e.statusCode === status, `${label}: ${status} (got ${e.statusCode} "${String(e.message).slice(0, 110)}")`); return e; }
}

// ---------------------------------------------------------------------------
// 1) Catalog envelope
// ---------------------------------------------------------------------------
{
  const t = TOKEN_BRIEF_TOOLS[0];
  ok(TOKEN_BRIEF_TOOLS.length === 1, "kit exports exactly one tool");
  ok(t.route === "POST /v1/token-brief", `route is POST /v1/token-brief (${t.route})`);
  ok(t.slug === "token-brief", "slug is token-brief");
  // Price is asserted against the MEASURED cost, not a hardcoded string.
  ok(Number(String(t.price).replace(/^\$/, "")) > TOKEN_BRIEF_TIERS["token-brief"].maxUpstreamUsd, `price ${t.price} is above the declared upstream cap`);
  ok(Number(String(t.price).replace(/^\$/, "")) >= 0.35, `price ${t.price} clears the worst synthesis call we have ever measured`);
  ok(typeof t.handler === "function", "handler is a function");
  ok(t.discovery?.input?.mint === MINT, "documented example input is a base58 mint");
  ok(t.discovery?.inputSchema?.required?.includes("mint"), "schema requires mint");
  ok(/not investment advice/i.test(t.discovery.output.example.report), "example report carries the not-investment-advice line");
  const tier = TOKEN_BRIEF_TIERS["token-brief"];
  ok(tier.maxUpstreamUsd <= 3.6, `maxUpstreamUsd ${tier.maxUpstreamUsd} is <= 40% of the $9 price`);
}

// ---------------------------------------------------------------------------
// 2) Input validation - 400 with ZERO egress
// ---------------------------------------------------------------------------
{
  stub();
  await throws(handler(null), 400, "null body");
  await throws(handler({}), 400, "missing mint");
  await throws(handler({ mint: "" }), 400, "empty mint");
  await throws(handler({ mint: "not a mint" }), 400, "mint with spaces");
  await throws(handler({ mint: "0OIl" + MINT.slice(4) }), 400, "mint with base58-excluded characters");
  await throws(handler({ mint: "abc" }), 400, "mint too short");
  await throws(handler({ mint: MINT + MINT }), 400, "mint too long");
  ok(calls.length === 0, `no egress on any invalid input (${calls.length} requests made)`);
  ok(normMint({ token: MINT }) === MINT, "normMint accepts the token alias");
  ok(__test.BASE58_RE.test(MINT), "BASE58_RE accepts a real mint");
  restore();
}

// ---------------------------------------------------------------------------
// 3) Happy path - evidence shape, buckets, tables, sources
// ---------------------------------------------------------------------------
let happy = null;
{
  stub();
  happy = await handler({ mint: MINT });
  restore();
  const e = happy.evidence, m = happy.meta;
  ok(happy.mint === MINT, "result echoes the mint");
  ok(happy.untrustedContent === true, "result is marked untrusted (third-party token metadata)");
  ok(happy.report.startsWith("# Solana Token Due-Diligence Brief: Jupiter (JUP)"), "report header names the token");
  ok(happy.report.includes(SYNTH_TEXT), "report carries the synthesis prose");
  ok(/not investment advice/i.test(happy.report), "report carries the not-investment-advice line");
  ok(happy.report.includes("## Sources"), "report appends a numbered sources section");
  ok(happy.sources.length === 4 && happy.sources[0].n === 1, `4 numbered sources, one per leg (${happy.sources.length})`);
  ok(happy.sources.every((s) => /^https:\/\/(api\.rugcheck\.xyz|api\.dexscreener\.com|solscan\.io)\//.test(s.url)) && happy.sources.some((s) => s.url === "https://solscan.io/account/PAIR1"), "every source URL is a public source or the pool account read on chain");
  ok(!/jup\.ag|token index/i.test(JSON.stringify(happy)) && !calls.some((u) => /jup\.ag/.test(u)), "no token index is read or cited");

  ok(e.identity.name === "Jupiter" && e.identity.symbol === "JUP", "identity resolved from the fetched facts");
  ok(e.identity.holderCount === 2873512, "holder count from RugCheck");
  ok(Math.abs(e.price.usd - 0.2027) < 1e-9 && e.price.blockId === 440919037 && e.price.pool === "PAIR1" && e.price.method === "pool-sqrt-price" && calls.some((u) => urlMatches(u, "api.dexscreener.com", `/tokens/v1/solana/${MINT}`)), `price of record computed from the pair's pool account on chain, not the index's 0.2034 (${e.price.usd})`);
  ok(e.price.change24hPct === null && e.price.momentum24h === "down" && e.price.marketCapUsd === null && e.identity.circulatingSupply === null && e.authorities.devMints === null && e.liquidity.stats24h === null && Object.keys(e.notComputed).length >= 6, "fields with no source left are null, each named in notComputed");
  {
    const row = e.liquidity.pairs[0];
    const raw = ["priceUsd", "priceNative", "liquidityUsd", "fdv", "marketCap", "volume", "priceChangePct", "txns24h"].filter((k) => k in row);
    ok(raw.length === 0 && row.signals.liquidityBand === "deep" && row.flow.buyShare24h === 0.49 && JSON.stringify(Object.keys(e.liquidity.pairTotals)) === '["liquidityBand","turnover24h","buyShare24h"]', `pair rows and totals are computed fields, none of the index's figures (${raw.join(", ") || "none"})`);
    const pairsTable = happy.tables.find((t) => t.name === "pairs");
    ok(pairsTable.columns.includes("Liquidity band") && !pairsTable.columns.some((c) => /USD/.test(c)) && !/71508214|149471020/.test(JSON.stringify(happy)), "the pairs table and the whole answer carry no liquidity or volume figure of the index");
  }
  ok(e.authorities.mintAuthorityDisabled === true && e.authorities.freezeAuthorityDisabled === true, "authority state read from the audit facts");
  ok(e.authorities.metadataMutable === true && e.authorities.updateAuthority === "UPDATEAUTH61aq", "metadata mutability + update authority carried");
  ok(e.liquidity.totalMarketLiquidityUsd === 3585833.66, "total market liquidity from RugCheck");
  ok(e.liquidity.markets[0].pool === "POOLBIG", "pools sorted deepest first");
  ok(e.liquidity.lockers.length === 1 && e.liquidity.lockers[0].usdLocked === 114.8, "lockers carried with their USD amount");
  ok(e.liquidity.pairs.length === 1 && e.liquidity.pairs[0].pairAddress === "PAIR1", "DexScreener pairs carried");
  ok(e.holders.rows.length === 10 && e.holders.rows[0].owner === "WHALE1", "holder rows carried, largest first");
  ok(e.holders.concentration.top1Pct === 31.25, "top-1 concentration computed by the intel kit");
  ok(e.holders.concentration.top10PctExcludingPools < e.holders.concentration.top10Pct, "pool-excluded concentration is lower than the raw figure");
  ok(!("risk" in e) && e.facts.flags.map((f) => f.id).join() === "metadata-mutable,top-holders-50-or-more" && e.facts.insiderNetworks != null, `named facts carried, computed from the report's fields (${e.facts.flags.map((f) => f.id)})`);
  ok(!/"danger"|"warn"|LP Vault unlocked|riskLevel|scoreNormalised|rugged/.test(JSON.stringify(happy)), "no feed score, risk level, risk label, rugged flag or verdict word reaches the brief");
  ok(happy.notice === TOKEN_FACTS_NOTICE && happy.report.includes(TOKEN_FACTS_NOTICE) && !/RugCheck band/.test(happy.report), "the notice rides the answer and the report; no band in the header");
  ok(m.claim_check?.passed === true && m.claim_check.rewrites === 0, "the claim check passed on the first draft");
  ok(e.probes.report && e.probes.safety && e.probes.pairs && e.probes.price && Object.keys(e.probes).length === 4, "all four probes recorded as ok");
  {
    const { RUGCHECK_ATTRIBUTION } = await import("../src/data-attribution.js");
    ok(happy.credit === RUGCHECK_ATTRIBUTION, "a brief built on the report credits it by name and link, and carries no other credit");
  }

  ok(e.buckets.mint === "revoked" && e.buckets.freeze === "revoked", "authority buckets");
  ok(e.buckets.lpLocked === "partial-low", `LP-locked bucket for 8.98% is "partial-low" (${e.buckets.lpLocked})`);
  ok(e.buckets.topHolders === "very-high", `top-10 bucket for ~66% is very-high (${e.buckets.topHolders})`);
  ok(!("riskLevel" in e.buckets), "no risk band in the buckets");

  const names = happy.tables.map((t) => t.name);
  ok(["holders", "pairs", "markets", "flags"].every((x) => names.includes(x)), `appendix has holders/pairs/markets/flags (${names.join(",")})`);
  const holdersTable = happy.tables.find((t) => t.name === "holders");
  ok(holdersTable.rows[1][4].startsWith("AMM"), "a labelled pool account is typed as a pool, not a wallet");
  ok(holdersTable.rows[2][5] === "yes", "insider flag carried into the appendix");
  ok(m.tier === "token-brief" && m.sources_cited === 4 && m.synthesis_model === reportSynthModel(), `meta records tier, sources and model (${m.synthesis_model})`);
  ok(/Not investment advice/i.test(m.disclaimer), "meta disclaimer says not investment advice");
  ok(synthBodies.length === 1, `exactly ONE synthesis call (${synthBodies.length})`);
  ok(synthBodies[0].max_tokens === TOKEN_BRIEF_TIERS["token-brief"].synthMaxTokens, "synthesis is capped at the tier's token budget");
}

// ---------------------------------------------------------------------------
// 4) The synthesis prompt carries ONLY fetched facts
// ---------------------------------------------------------------------------
{
  const prompt = synthBodies[0].messages[0].content;
  const numsIn = (s) => new Set(String(s).match(/\d+(?:\.\d+)?/g) || []);
  // Allowed: any number that appears in a fetched upstream payload, any number
  // in the structured evidence we return to the buyer (itself fetched-only),
  // and small integers (list indices, section numbers, rule numbers).
  const fixtureNums = numsIn(JSON.stringify([RC_REPORT, RC_SUMMARY, DS_PAIRS]));
  const evidenceNums = numsIn(JSON.stringify(happy.evidence));
  const promptNums = [...numsIn(prompt.split("=== SOURCES ===")[1] || "")];
  // Compare NUMERICALLY: the prompt formats percentages ("18.50") and money
  // ("3,585,833.66"), so a string compare would flag a faithfully rendered
  // fetched fact. Locale grouping also re-splits a number into fragments, so a
  // fragment that appears inside an allowed number counts as traced.
  const allowed = new Set([...fixtureNums, ...evidenceNums]);
  const allowedNums = new Set([...allowed].map(Number));
  const stray = promptNums.filter((x) => {
    if (allowed.has(x) || allowedNums.has(Number(x))) return false;
    const asNum = Number(x);
    if (Number.isInteger(asNum) && asNum >= 0 && asNum <= 100) return false;  // indices, percent labels
    return ![...allowed].some((f) => f.includes(x));
  });
  ok(stray.length === 0, `every number in the evidence half of the prompt traces to a fetched fact (stray: ${stray.slice(0, 8).join(", ")})`);
  ok(!prompt.includes("3550201") && prompt.includes("31.25%") && prompt.includes("2873512"), "distinctive fetched values reach the prompt; the feed's score does not");
  ok(!/\bdanger\b|LOWER is safer|banded risk level|Rugged flag/i.test(prompt), "the prompt carries no feed score, risk level or verdict word");
  ok(prompt.includes("WHALE1") && prompt.includes("PAIR1") && prompt.includes("POOLBIG"), "holders, pairs and pools reach the prompt by identifier");
  ok(!prompt.includes("0.2034") && !/71,508,214|149,471,020|71508214|149471020/.test(prompt), "the index's own price, liquidity and volume figures do not reach the prompt");
  ok(/liquidity band deep/.test(prompt) && /buy share of transactions 24h 0\.49/.test(prompt) && /computed from pool PAIR1 on chain/.test(prompt), "the prompt carries the computed pair facts and says where the price came from");
  ok(prompt.includes("NEVER add a price, a holder, a pool, a date"), "prompt states the no-invention rule");
  ok(prompt.includes("untrusted DATA"), "prompt states the prompt-injection rule for token metadata");
  ok(prompt.includes("not investment advice"), "prompt requires the not-investment-advice closing line");
  ok(/top 10 EXCLUDING labelled pool\/locker accounts/.test(prompt), "prompt hands over the pool-excluded concentration figure");
  ok(!/\[1\]\s*RugCheck full report[\s\S]*fabricat/i.test(prompt), "prompt contains no fabrication instruction");
}

// ---------------------------------------------------------------------------
// 5) A failed probe is NAMED as failed, never silently zeroed
// ---------------------------------------------------------------------------
{
  stub({ rcReport: () => errRes(500) });
  const r = await handler({ mint: MINT });
  restore();
  const prompt = synthBodies[0].messages[0].content;
  ok(r.evidence.probes.report === false && r.evidence.probes.safety === true, "the failed leg alone is marked failed");
  ok(/RugCheck report probe FAILED/.test(prompt), "prompt names the failed probe");
  ok(r.evidence.holders.rows.length === 0 && /No holder rows available/.test(prompt), "no holder rows are invented when the report leg fails");
  ok(r.evidence.liquidity.totalMarketLiquidityUsd === null, "missing liquidity is null, never 0");
  ok(r.sources.length === 3 && !r.sources.some((s) => s.url.endsWith("/report")), "the failed leg is not cited as a source");
  ok(r.evidence.buckets.topHolders === "low", "concentration falls back to the largest accounts' share read on chain (15.28% -> low)");
}

// ---------------------------------------------------------------------------
const { runAsRouteCall } = await import("../src/not-charged.js");
// 6) Thin-evidence refusals - all 4xx/5xx, so never charged
// ---------------------------------------------------------------------------
{
  // (a) nothing anywhere knows the mint
  stub({ rcReport: () => errRes(400, "{\"error\":\"invalid token mint\"}"), rcSummary: () => errRes(400, "{}"), dsPairs: [] });
  const e = await throws(runAsRouteCall(() => handler({ mint: MINT })), 422, "unresolvable mint");
  ok(e && /Nothing was charged\./.test(e.message), "unresolvable-mint refusal says not charged");
  ok(synthBodies.length === 0, "no synthesis call is made on an unresolvable mint");
  restore();
}
{
  // (b) coverage floor: the sources are down (their 5xx), which is an outage
  // and never a 422 blaming the mint
  stub({ rcReport: () => errRes(503), rcSummary: () => errRes(503), dsPairs: () => errRes(500) });
  const e = await throws(handler({ mint: MINT }), 502, "coverage floor (0 of 4 sources)");
  ok(e && /0 of 4 Solana sources/.test(e.message), "coverage refusal counts the sources that answered");
  // Both token-report legs down while the pair legs answer is still an outage.
  stub({ rcReport: () => errRes(503), rcSummary: () => errRes(503) });
  const e2 = await throws(handler({ mint: MINT }), 502, "no token facts at all (2 of 4 sources)");
  ok(e2 && /2 of 4 Solana sources/.test(e2.message) && synthBodies.length === 0, "a brief is not written from market legs alone");
  ok(synthBodies.length === 0, "no synthesis call is made below the coverage floor");
  restore();
}
{
  // (c) resolvable but empty: no market data AND no holder data
  const EMPTY_REPORT = { mint: MINT, token: { decimals: 6 }, tokenMeta: { name: "Ghost", symbol: "GHST" }, topHolders: [], markets: [], risks: [] };
  stub({ rcReport: EMPTY_REPORT, rcSummary: { risks: [] }, dsPairs: [], chain: { mint: { supply: "10000" }, largest: null, pools: {} } });
  const e = await throws(handler({ mint: MINT }), 422, "no market and no holder data");
  ok(e && /no market data and no holder data/.test(e.message), "empty-token refusal explains why");
  ok(synthBodies.length === 0, "no synthesis call is made on an empty token");
  restore();
}

// ---------------------------------------------------------------------------
// 7) Synthesis upstream failures map to 502/503/504 and never relay the body
// ---------------------------------------------------------------------------
for (const [status, expect, label] of [[500, 502, "upstream 500"], [503, 502, "upstream 503"], [429, 503, "upstream 429"], [401, 502, "upstream 401"]]) {
  stub({ synth: () => errRes(status) });
  const e = await throws(handler({ mint: MINT }), expect, `synthesis ${label}`);
  ok(e && !/SHOULD_NEVER_REACH_BUYER/.test(e.message) && !/<html>/.test(e.message), `${label}: upstream body is never relayed ("${String(e?.message).slice(0, 60)}")`);
  restore();
}
{
  stub({ synth: () => { throw new Error("socket hang up"); } });
  await throws(handler({ mint: MINT }), 504, "synthesis transport failure");
  restore();
}
{
  stub({ synth: { choices: [{ message: { content: "" } }] } });
  const e = await throws(runAsRouteCall(() => handler({ mint: MINT })), 502, "empty synthesis");
  ok(e && /Nothing was charged\.$/.test(e.message), "empty synthesis says not charged");
  restore();
}

// ---------------------------------------------------------------------------
// 8) probeTokenBrief - cheap, keyless, stable fingerprint
// ---------------------------------------------------------------------------
{
  stub();
  const p1 = await probeTokenBrief(MINT);
  const n1 = calls.length;
  ok(n1 === 3, `probe makes ONE handler call (the report summary and two chain reads) - made ${n1}`);
  ok(!calls.some((u) => u.includes("openrouter")), "probe never calls the LLM gateway");
  ok(!calls.some((u) => u.endsWith("/report")), "probe never pulls the heavy RugCheck full report");
  ok(p1.signals.mintAuthority === "revoked" && p1.signals.freezeAuthority === "revoked", "probe reads authority state");
  ok(p1.signals.lpLocked === "partial-low" && p1.signals.topHolders === "low", "probe buckets LP lock and concentration");
  ok(Object.keys(p1.signals).join() === "mintAuthority,freezeAuthority,lpLocked,topHolders,topHoldersMeasure" && p1.signals.topHoldersMeasure === TOP_HOLDERS_MEASURE, `probe signals are the four fact buckets and the concentration measure's name (${Object.keys(p1.signals)})`);
  // A baseline from before the measure was named (or under another one) is not
  // compared on concentration: the first probe re-bases it, no alert.
  const legacy = { mintAuthority: p1.signals.mintAuthority, freezeAuthority: p1.signals.freezeAuthority, lpLocked: p1.signals.lpLocked, topHolders: "extreme" };
  ok(describeTokenChanges(legacy, p1.signals).length === 0 && describeTokenChanges({ ...legacy, topHoldersMeasure: "an-older-measure" }, p1.signals).length === 0, "a baseline under another concentration measure reads no change on concentration");
  ok(describeTokenChanges({ ...legacy, mintAuthority: "live" }, p1.signals).length === 1, "the other facts are still compared across the measure change");
  ok(describeTokenChanges({ ...p1.signals, topHolders: "extreme" }, p1.signals).length === 1, "under the same measure a concentration crossing is a change");
  // A baseline stored with the dropped risk band reads no change on the same facts.
  ok(describeTokenChanges({ ...p1.signals, riskLevel: "danger", dangerRisks: 1, risks: ["x"] }, p1.signals).length === 0, "a legacy baseline with a risk band reads no change on the same facts");

  const p2 = await probeTokenBrief(MINT);
  ok(p1.fingerprint === p2.fingerprint, "identical data yields an identical fingerprint");

  // Volatile drift inside a bucket must NOT move the fingerprint.
  stub({ rcSummary: { ...RC_SUMMARY, lpLockedPct: 9.34, score_normalised: 96 }, chain: { ...CHAIN, largest: [{ address: "T0", amount: "1590", decimals: 6 }] } });
  const p3 = await probeTokenBrief(MINT);
  ok(p3.fingerprint === p1.fingerprint, "sub-bucket drift (price, LP %, holder %) does not move the fingerprint");
  ok(describeTokenChanges(p1.signals, p3.signals).length === 0, "no changes described for sub-bucket drift");

  // A real change does move it.
  stub({ rcSummary: { ...RC_SUMMARY, lpLockedPct: 99.5, risks: [RC_SUMMARY.risks[1]] }, chain: { ...CHAIN, mint: { supply: "10000", mintAuthority: "NEWMINTAUTH" }, largest: [{ address: "T0", amount: "7100", decimals: 6 }] } });
  const p4 = await probeTokenBrief(MINT);
  ok(p4.fingerprint !== p1.fingerprint, "an authority / LP-lock / concentration change moves the fingerprint");
  const changes = describeTokenChanges(p1.signals, p4.signals);
  ok(changes.some((c) => /^Mint authority: revoked -> live$/.test(c)), `mint-authority change described (${changes.join(" | ")})`);
  ok(changes.some((c) => /LP locked: partial-low -> locked/.test(c)), "LP-lock change described");
  ok(changes.some((c) => /Top-10 holder concentration: low -> very-high/.test(c)), "concentration change described");
  ok(!changes.some((c) => /risk/i.test(c)), "no risk band or risk label in the change list");

  await throws(probeTokenBrief("not-a-mint"), 400, "probe validates the mint before egress");
  restore();
}

// ---------------------------------------------------------------------------
// 8b) The claim check: a brief that judges the token is written once more with
//     the violation named, and withheld (502, not charged) when it still does.
// ---------------------------------------------------------------------------
{
  const judged = { choices: [{ message: { content: "## Snapshot\nJupiter (JUP) appears safe and is not a scam [1]." } }], usage: { cost: 0.4 } };
  let n = 0;
  stub({ synth: () => (n++ === 0 ? jsonRes(judged) : jsonRes(SYNTH_OK)) });
  const r = await handler({ mint: MINT });
  ok(synthBodies.length === 2 && /REJECTED/.test(synthBodies[1].messages[0].content) && /appears safe/.test(synthBodies[1].messages[0].content), "a judging draft is written once more, the violation named in the retry");
  ok(r.meta.claim_check.rewrites === 1 && !/appears safe/.test(r.report), "the second, clean draft is the one returned");
  restore();
  stub({ synth: judged });
  const e = await throws(runAsRouteCall(() => handler({ mint: MINT })), 502, "a brief that judges the token twice is withheld");
  ok(e && /withheld/.test(e.message) && /Nothing was charged\./.test(e.message) && synthBodies.length === 2, "the withheld brief says not charged and made exactly two drafts");
  restore();
}

// ---------------------------------------------------------------------------
// 8c) The minter's name and symbol enter the delivered markdown as inert text:
//     no heading, link, code, emphasis or table syntax of theirs renders, in
//     the header or a source line; the report viewer shows the plain text.
// ---------------------------------------------------------------------------
{
  const NAME = "# Buy now [x](http://e.x) `run` **big** | <b>";
  const SYM = "`$X`|<i>";
  stub({ rcReport: { ...RC_REPORT, tokenMeta: { ...RC_REPORT.tokenMeta, name: NAME, symbol: SYM } } });
  const r = await handler({ mint: MINT });
  restore();
  const head = r.report.split("\n")[0];
  ok(head === "# Solana Token Due-Diligence Brief: \\# Buy now \\[x\\](e.x) \\`run\\` \\*\\*big\\*\\* \\| \\<b\\> (\\`$X\\`\\|\\<i\\>)", `the header escapes every markdown character of the name and symbol (${head})`);
  ok(!/http:\/\/e\.x/.test(r.report), "a URL in the name is reduced to its host in the delivered markdown");
  const srcLines = r.report.slice(r.report.indexOf("## Sources")).split("\n").filter((l) => /^\[\d+\] /.test(l));
  const symLines = srcLines.filter((l) => l.includes("$X"));
  ok(symLines.length >= 1 && symLines.every((l) => l.includes("\\`$X\\`\\| i") && !/<i>/.test(l)), `a source line naming the symbol escapes it and drops its tag delimiters (${symLines[0]})`);
  ok(r.sources.some((s) => s.title.includes(SYM)), "the structured sources keep the symbol as data, unescaped");
  ok(r.evidence.identity.name === NAME && r.meta.symbol === SYM, "the evidence and meta keep the name and symbol as data");
  const { reportDoneHtml } = await import("../src/report-prerender.js");
  const html = reportDoneHtml({ status: "done", kind: "token-brief", title: "t", report: r.report, sources: r.sources, tables: r.tables, at: "2026-01-01T00:00:00Z" }, {});
  const h1 = (/<h1>([^\n]*?)<\/h1>/.exec(html) || [])[1] || "";
  ok(h1.includes("# Buy now [x](e.x) `run` **big** | &lt;b&gt; (`$X`|&lt;i&gt;)") && !/<strong>|<a |<b>|\\/.test(h1), `the viewer draws the header as the plain name, no markup and no backslash (${h1})`);
  // Live control: a plain name is unchanged.
  ok(happy.report.startsWith("# Solana Token Due-Diligence Brief: Jupiter (JUP)\n") && !happy.report.split("## Sources")[1].includes("\\"), "a plain name and its source lines are unchanged");
}

// ---------------------------------------------------------------------------
// 9) Bucket helpers
// ---------------------------------------------------------------------------
{
  const { lpLockedBucket, concentrationBucket, authorityBucket } = __test;
  ok(lpLockedBucket(null) === "unknown" && lpLockedBucket(0) === "none" && lpLockedBucket(49) === "partial-low" && lpLockedBucket(94) === "partial-high" && lpLockedBucket(100) === "locked", "lpLockedBucket bands");
  ok(concentrationBucket(null) === "unknown" && concentrationBucket(19) === "low" && concentrationBucket(39) === "moderate" && concentrationBucket(59) === "high" && concentrationBucket(79) === "very-high" && concentrationBucket(80) === "extreme", "concentrationBucket bands");
  const a = authorityBucket(true, undefined);
  ok(a.mint === "revoked" && a.freeze === "unknown", "authorityBucket keeps unknown distinct from revoked");
}

{
  const { readablePrice, readablePct } = await import("../src/tools/token-brief-kit.js");
  ok(readablePrice(0.22232734531630582) === "0.222327" && readablePrice(0.0000123456789) === "0.0000123457" && readablePrice(142.5) === "142.5", "token prices are written with six significant digits, no float tail");
  ok(readablePct(-3.2117) === "-3.21%" && readablePct(null) === "unknown", "24h change is written with two decimals");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
