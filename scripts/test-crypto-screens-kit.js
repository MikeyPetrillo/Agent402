import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
// scripts/test-crypto-screens-kit.js
// Offline tests for src/tools/crypto-screens-kit.js. No network and no key:
// globalThis.fetch is a stub that answers each upstream path from a small
// fixture, so every number asserted here is one the handler computed. Covers
//   - the catalog envelope (7 tools, prices, GET routes, the source credit in
//     the description, the published example and every answer),
//   - each tool's computed values on its fixture (weights, medians, shares,
//     deviations, concentration, flags and the thresholds that set them),
//   - the cache: a repeat call inside the window makes no second upstream
//     read, and a large document is kept as its reduced form,
//   - the shared budget: an uncached read with the minute spent is a 503
//     before any upstream call, and a cached answer still serves,
//   - a deployment without a key: the pool endpoints' 401 is a 503, never a
//     relayed body; and the two pool tools sit in METERED_SLUGS,
//   - input validation (400) before any egress, and the 422s,
//   - wording: no advice, rating or trade-direction words in any description,
//     flag or published example.

import { CRYPTO_SCREENS_TOOLS, KEY_ONLY_SCREEN_SLUGS, SCREENS_MAX_TTL_MS, SCREEN_TTL, SCREEN_READS, readsPerDay, FUNDING_PAGE_CAP, FUNDING_PER_PAGE, UNKNOWN_ID_MAX, UNKNOWN_ID_TTL_MS, ANSWER_MEMO_MAX, DEX_BOARD_PAGES, DEX_BOARD_POOLS, resetScreensMemory, __test } from "../src/tools/crypto-screens-kit.js";
import { clearCryptoMarketsCache, resetCgRateLimit, TTL, cgGet } from "../src/tools/crypto-markets-kit.js";
import { COINGECKO_CREDIT, HYPERLIQUID_ATTRIBUTION, COINGECKO_API_URL, attributionTailOf } from "../src/data-attribution.js";
import { METERED_SLUGS } from "../src/metered-slugs.js";
import { RAW_MARKET_FIELDS } from "../src/resale-terms.js";
import { __hlShared } from "../src/tools/hyperliquid-shared.js";
import { cgDayCaps } from "../src/tools/coingecko-rate.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
const near = (a, b, eps = 1e-6) => typeof a === "number" && Math.abs(a - b) <= eps;
// No answer carries a field on the source-figure denylist, at any depth.
const RAW = new Set(RAW_MARKET_FIELDS);
const rawPaths = (v, path = "", acc = []) => { if (Array.isArray(v)) v.forEach((x) => rawPaths(x, `${path}[]`, acc)); else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { const at = path ? `${path}.${k}` : k; if (RAW.has(k)) acc.push(at); rawPaths(x, at, acc); } return acc; };
const noSourceFigure = (label, out) => { const hits = rawPaths(out); ok(hits.length === 0, `${label}: no source figure in the answer (${hits.join(", ") || "none"})`); };
// funding-screener also reads the venues' funding hours from Hyperliquid, and credits both.
const creditOf = (slug) => (slug === "funding-screener" ? `${HYPERLIQUID_ATTRIBUTION} ${COINGECKO_CREDIT}` : COINGECKO_CREDIT);
const answered = new Set(), uncredited = [];
const h = (slug) => {
  const fn = CRYPTO_SCREENS_TOOLS.find((t) => t.slug === slug).handler;
  return (...args) => { resetCgRateLimit(); return fn(...args).then((r) => { answered.add(slug); if (r?.credit !== creditOf(slug)) uncredited.push(slug); return r; }); };
};
const raw = (slug) => CRYPTO_SCREENS_TOOLS.find((t) => t.slug === slug).handler;
async function throws(promise, status, label, re) {
  try { await promise; fail++; console.error(`ASSERT FAIL - ${label} (did not throw)`); }
  catch (e) {
    if (e.statusCode === status && (!re || re.test(e.message))) { pass++; console.log(`ok - ${label} -> ${status}`); }
    else { fail++; console.error(`ASSERT FAIL - ${label}: expected ${status}${re ? ` /${re.source}/` : ""}, got ${e.statusCode} (${e.message})`); }
  }
}

// ----------------------------------------------------------------------------
// fetch stub: first matching [test, responder] wins; every call is recorded
// ----------------------------------------------------------------------------
const calls = [];
let routes = [];
let hourReads = 0, hoursDown = false;
const hl = (hours) => ({ fundingRate: "0.0001", nextFundingTime: 1, ...(hours ? { fundingIntervalHours: hours } : {}) });
const HOURS_DOC = [["BTC", [["BinPerp", hl(8)], ["HlPerp", hl(1)], ["BybitPerp", hl(8)]]], ["ALT", [["BinPerp", hl(4)], ["HlPerp", hl(1)], ["BybitPerp", hl(null)]]], ["kDOG", [["BinPerp", hl(4)], ["BybitPerp", null]]]];
const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300, status, headers: { get: () => null },
  json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  // The venues' funding hours (Hyperliquid's API), counted apart from the reads of the priced source.
  if (u.host === "api.hyperliquid.xyz") { hourReads++; return hoursDown ? jsonRes(500, { error: "down" }) : jsonRes(200, HOURS_DOC); }
  calls.push({ url: u, headers: init?.headers || {} });
  for (const [test, responder] of routes) if (test(u)) return typeof responder === "function" ? responder(u) : responder;
  return jsonRes(404, { error: "not found" });
};
const path = (p) => (u) => u.pathname === `/api/v3${p}`;
// A paged list answer: its body and the `link` and `total` headers the upstream sends.
const pagedRes = (body, { next, page = 1, last = 110 } = {}) => {
  const link = [`<https://api.coingecko.com/api/v3/derivatives?page=1&per_page=250>; rel="first"`, `<https://api.coingecko.com/api/v3/derivatives?page=${last}&per_page=250>; rel="last"`, ...(next ? [`<https://api.coingecko.com/api/v3/derivatives?page=${page + 1}&per_page=250>; rel="next"`] : [])].join(", ");
  const h = { link, total: String(last * 250), "per-page": "250" };
  return { ...jsonRes(200, body), headers: { get: (k) => h[String(k).toLowerCase()] ?? null } };
};
// 250 tickers, all above every floor, distinct per page (three coins on three venues each, the rest filler).
const fullPage = (n) => Array.from({ length: 250 }, (_, k) => ({ market: `Venue ${k % 3}`, symbol: `S${n}-${k}`, index_id: k < 9 ? `C${Math.floor(k / 3)}` : `F${n}X${k}`, funding_rate: 0.01 * (k % 3), open_interest: 900_000_000 - n * 1_000_000 - k * 100, basis: 0.05, volume_24h: 1, contract_type: "perpetual", expired_at: null }));
const reset = () => { calls.length = 0; clearCryptoMarketsCache(); resetCgRateLimit(); resetScreensMemory(); };
for (const k of ["COINGECKO_API_KEY", "COINGECKO_API_TIER", "COINGECKO_MAX_PER_MIN", "COINGECKO_DAILY_MAX"]) delete process.env[k];

// ----------------------------------------------------------------------------
// Catalog envelope
// ----------------------------------------------------------------------------
const SLUGS = ["funding-screener", "stablecoin-depeg-watch", "exchange-spread", "defi-screener", "chain-board", "dex-volume-board", "dex-pool-health"];
ok(CRYPTO_SCREENS_TOOLS.length === SLUGS.length && SLUGS.every((s) => CRYPTO_SCREENS_TOOLS.some((t) => t.slug === s)), `the kit exports the ${SLUGS.length} tools`);
// Words that would turn a measurement into advice, a rating or a trade call.
const ADVICE = /\b(buy now|sell now|should (buy|sell)|strong (buy|sell)|recommend\w*|opportunit\w+|rating|rated|safe to|guarantee\w*|profit\w*|undervalued|overvalued|bullish|bearish)\b/i;
for (const t of CRYPTO_SCREENS_TOOLS) {
  ok(t.price === "$0.005", `${t.slug}: priced $0.005`);
  ok(/^GET \/api\/[a-z0-9-]+$/.test(t.route) && t.route === `GET /api/${t.slug}`, `${t.slug}: GET route named after the slug`);
  ok(t.category === "crypto" && Array.isArray(t.tags) && t.tags.length >= 5, `${t.slug}: category and tags`);
  ok(!/\u2014/.test(t.description) && !/\u2014/.test(JSON.stringify(t.discovery)), `${t.slug}: no em dash`);
  ok(t.attribution === "coingecko" && attributionTailOf(t.description) === COINGECKO_CREDIT && t.description.includes(COINGECKO_API_URL), `${t.slug}: description ends with the linked credit`);
  ok(t.credit === COINGECKO_CREDIT && t.discovery.output.example.credit === creditOf(t.slug), `${t.slug}: published example carries the credit`);
  ok(/Deterministic code over market data/.test(t.description) && t.modelBacked !== true, `${t.slug}: says it is deterministic code, and is not marked model-backed`);
  noSourceFigure(`${t.slug} published example`, t.discovery.output.example);
  ok(/`method`/.test(t.description), `${t.slug}: the description points to the answer's \`method\` field`);
  ok(!ADVICE.test(t.description) &&!ADVICE.test(JSON.stringify(t.discovery.output.example)) && !ADVICE.test(t.name), `${t.slug}: no advice, rating or trade-direction wording`);
  ok(t.discovery.output.example.source === "coingecko" && typeof t.discovery.output.example.fetchedAt === "string", `${t.slug}: example carries source and fetchedAt`);
  ok(typeof t.handler === "function" && t.handler.__budgetMs > 0, `${t.slug}: handler runs under a budget`);
  ok(t.endsAtCeiling !== true, `${t.slug}: not declared as ending at a run's ceiling (the shared budget read and the retry wait do not)`);
}
ok(ADVICE.test("a strong buy") && ADVICE.test("an arbitrage opportunity") && !ADVICE.test("buy share of trades"), "control: the wording check catches advice and passes a measured buy share");
ok(KEY_ONLY_SCREEN_SLUGS.length === 2 && KEY_ONLY_SCREEN_SLUGS.every((s) => METERED_SLUGS.has(s)), "the two key-only pool tools are in METERED_SLUGS (CI holds no key)");
ok(SLUGS.filter((s) => !KEY_ONLY_SCREEN_SLUGS.includes(s)).every((s) => !METERED_SLUGS.has(s)), "the keyless tools are not in METERED_SLUGS");
const MINUTE = 60_000;
ok(SCREENS_MAX_TTL_MS === 30 * MINUTE && SCREENS_MAX_TTL_MS === maxOf(Object.entries(SCREEN_TTL).filter(([k]) => k !== "chainPlatforms").map(([, ms]) => ms)), "the oldest market reading the kit reports is its longest market-data window (the chain list, reference data, is kept longer)");
// Each tool's documents are kept for as long as the data behind them moves, and
// the windows together fit the key's daily budget: one caller per tool polling
// without pause spends (documents read) x (1440 / window minutes) reads a day.
ok(JSON.stringify(SCREEN_TTL) === JSON.stringify({ funding: 30 * MINUTE, depeg: 15 * MINUTE, spread: 5 * MINUTE, defi: 30 * MINUTE, chainMarkets: 30 * MINUTE, chainPlatforms: 360 * MINUTE, dexBoard: 30 * MINUTE, poolTrades: 5 * MINUTE, pool: 30 * MINUTE }) && Object.values(SCREEN_TTL).every((ms) => ms >= 5 * MINUTE),
  `the cache windows: funding, DeFi screen, chain and DEX boards and a pool's totals 30 min, depeg 15 min, spread and a pool's trades 5 min, the chain list 6 h (${JSON.stringify(SCREEN_TTL)})`);
{
  const perDay = Object.fromEntries(SLUGS.map((s) => [s, readsPerDay(s)]));
  const total = Object.values(perDay).reduce((a, b) => a + b, 0);
  console.log(`  reads a day, one caller per tool polling without pause: ${JSON.stringify(perDay)} total ${total}`);
  ok(Object.keys(SCREEN_READS).sort().join() === [...SLUGS].sort().join() && JSON.stringify(perDay) === JSON.stringify({ "funding-screener": 1152, "stablecoin-depeg-watch": 96, "exchange-spread": 288, "defi-screener": 48, "chain-board": 100, "dex-volume-board": 48, "dex-pool-health": 336 }), "reads a day per tool are (documents read) x (1440 / window minutes)");
  ok(SCREEN_READS["funding-screener"][0][1] === FUNDING_PAGE_CAP && FUNDING_PER_PAGE === 250, `funding-screener's documents per call are its page cap (${FUNDING_PAGE_CAP} pages of ${FUNDING_PER_PAGE})`);
  // The production day (COINGECKO_DAILY_MAX 3000 on the deployment) less the
  // reserve kept for the other CoinGecko tools is the screens' ceiling: one
  // caller per tool polling without pause fits inside it.
  const PROD_DAILY_MAX = 3000;
  const screensDay = cgDayCaps(PROD_DAILY_MAX).screens;
  ok(total <= screensDay, `continuous polling of every tool stays within the screens' share of the production day (${total} of ${screensDay} reads)`);
  // A cold funding call reads at most half of the default minute bucket (80), so the other tools keep the rest of the minute.
  ok(FUNDING_PAGE_CAP <= 80 / 2, `a cold funding call's pages fit in half the minute bucket (${FUNDING_PAGE_CAP} of 80)`);
}
{
  const d = (slug) => CRYPTO_SCREENS_TOOLS.find((t) => t.slug === slug).description;
  const said = (slug) => / refreshed every (\d+) minutes[ .,]/.exec(d(slug));
  const want = { "funding-screener": SCREEN_TTL.funding, "stablecoin-depeg-watch": SCREEN_TTL.depeg, "exchange-spread": SCREEN_TTL.spread, "defi-screener": SCREEN_TTL.defi, "chain-board": SCREEN_TTL.chainMarkets, "dex-volume-board": SCREEN_TTL.dexBoard, "dex-pool-health": SCREEN_TTL.poolTrades };
  const off = Object.entries(want).filter(([slug, w]) => Number(said(slug)?.[1]) * MINUTE !== w).map(([slug]) => slug);
  ok(off.length === 0, `each listing states its own refresh window (${off.join(", ") || "all seven"})`);
  ok(d("chain-board").includes(`(the list of chains every ${SCREEN_TTL.chainPlatforms / (60 * MINUTE)} hours)`) && d("dex-pool-health").includes(`recent trades refreshed every ${SCREEN_TTL.poolTrades / MINUTE} minutes, the pool's liquidity, 24h volume and 24h counts every ${SCREEN_TTL.pool / MINUTE} minutes`), "chain-board states the chain list's window and dex-pool-health the pool totals' window");
  ok(CRYPTO_SCREENS_TOOLS.every((t) => !/\bcached \d+ (seconds|minutes)/.test(t.description)), "no listing states a window the kit no longer uses");
}

// pure helpers
ok(__test.median([3, 1, 2]) === 2 && __test.median([4, 1, 3, 2]) === 2.5 && __test.median([]) === null, "median: odd, even, empty");
ok(near(__test.quantile([0, 10, 20, 30, 40], 0.25), 10) && near(__test.quantile([0, 10], 0.9), 9), "quantile interpolates");
ok(near(__test.hhi([50, 50]), 5000) && near(__test.hhi([100]), 10000) && __test.hhi([0, 0]) === null, "hhi on the 0-10000 scale");
ok(near(__test.weightedMean([{ v: 1, w: 1 }, { v: 3, w: 3 }], (r) => r.v, (r) => r.w), 2.5), "weighted mean");

// ----------------------------------------------------------------------------
// funding-screener
// ----------------------------------------------------------------------------
const perp = (market, symbol, index_id, funding_rate, open_interest, basis = 0.05, extra = {}) =>
  ({ market, symbol, index_id, funding_rate, open_interest, basis, volume_24h: 1_000_000, contract_type: "perpetual", expired_at: null, price: "100", ...extra });
// The made-up venues below are given 8-hour rates; the real venues' hours are tested in their own block after them.
__test.setDocHours(() => 8);
const DERIVATIVES = [
  perp("Alpha Futures", "ETHUSDT", "ETH", 0.01, 6_000_000, 0.04),
  perp("Beta Futures", "ETH-PERP", "ETH", -0.02, 2_000_000, 0.06),
  perp("Gamma Futures", "ETH_USDT", "ETH", 0.05, 2_000_000, 0.1),
  perp("Delta Futures", "ETHUSD", "eth", 0.0, 1_500_000, null),
  perp("Tiny Futures", "ETHUSDT", "ETH", 0.9, 500_000),                                   // under the default floor, above the reduce floor
  perp("Dust Futures", "ETHUSDT", "ETH", 5, 50_000),                                      // under the reduce floor: never kept
  perp("Old Futures", "ETHUSDT", "ETH", 3, 9_000_000, 0.05, { expired_at: 1700000000 }),    // expired
  perp("Dated Futures", "ETH-DEC", "ETH", 3, 9_000_000, 0.05, { contract_type: "futures" }), // not a perpetual
  perp("No Funding", "ETHUSDT", "ETH", null, 9_000_000),                                  // no funding rate
  perp("Alpha Futures", "BTCUSDT", "BTC", 0.01, 10_000_000),
  perp("Beta Futures", "BTC-PERP", "BTC", 0.012, 5_000_000),
  perp("Gamma Futures", "BTC_USDT", "BTC", 0.011, 5_000_000),
  perp("Alpha Futures", "SOLUSDT", "SOL", 0.03, 3_000_000),
  perp("Beta Futures", "SOL-PERP", "SOL", -0.03, 3_000_000), // two venues only: off the board
];
routes = [[path("/derivatives"), () => jsonRes(200, DERIVATIVES)]];
reset();
{
  const keptPage = __test.reducePerps.fn(DERIVATIVES), kept = keptPage.rows;
  ok(keptPage.objects === DERIVATIVES.length && keptPage.next === false && keptPage.lowestOi === 50_000, "a page records its ticker count, its lowest open interest and that a short page is the last");
  ok(kept.length === 10 && kept.every((r) => r.length === 7), `the derivatives document is reduced to live perpetuals with funding above the floor (${kept.length} of ${DERIVATIVES.length} rows, 7 fields each)`);
  const out = await h("funding-screener")({ coin: "eth" });
  ok(out.mode === "coin" && out.coin === "ETH" && out.venues === 4 && out.minOpenInterestUsd === 1_000_000, "coin mode: the four venues above the default floor, ticker case-folded");
  // weights 6, 2, 2, 1.5 (millions): (0.01*6 - 0.02*2 + 0.05*2 + 0) / 11.5
  ok(near(out.funding.oiWeightedPct, +(0.12 / 11.5).toFixed(6)), `open-interest-weighted funding (${out.funding.oiWeightedPct})`);
  ok(near(out.funding.medianPct, 0.005) && !("minPct" in out.funding) && !("maxPct" in out.funding) && near(out.funding.dispersionPct, 0.07), "median and dispersion; no single venue's rate as min or max");
  ok(near(out.funding.annualizedOiWeightedPct, +((0.12 / 11.5) * 1095).toFixed(4), 1e-3) && near(out.funding.annualizedMedianPct, 5.475, 1e-3) && out.funding.unit === "percent per 8 hours" && !("annualizationAssumes" in out.funding), "annualized from the 8-hour rate, with no assumed interval");
  ok(/does not say whether it is the last settled or the current rate/.test(out.funding.rateType) && /last settled or the current rate/.test(CRYPTO_SCREENS_TOOLS[0].description), "the answer and the description say what kind of rate the source lists");
  ok(out.funding.positiveVenueSharePct === 50, "half the venues pay positive funding");
  ok(out.openInterest.tier === "under $100M" && !("totalUsd" in out.openInterest) && near(out.openInterest.topVenueSharePct, 52.17) && out.openInterest.hhi === Math.round(__test.hhi([6, 2, 2, 1.5])), "open interest as a tier, top share and concentration index");
  ok(near(out.basis.oiWeightedPct, +((0.04 * 6 + 0.06 * 2 + 0.1 * 2) / 10).toFixed(4)) && near(out.basis.medianPct, 0.06) && near(out.basis.rangePct, 0.06) && !("minPct" in out.basis), "basis is weighted over the venues that report one, with its median and range");
  ok(out.highest[0].venue === "Gamma Futures" && out.highest[0].rank === 1 && out.highest[0].annualizedPct === 54.75 && near(out.highest[0].vsMedianPct, 0.045) && out.highest[0].percentile === 100 && near(out.highest[0].basisVsMedianPct, 0.04), "highest venue ranked first: annualized, against the median, its percentile and basis gap");
  ok(out.highest[0].flags.join() === "extreme-positive-funding" && out.lowest[0].flags.length === 0, `a venue at 50% a year or more is flagged (${out.highest[0].flags.join()})`);
  ok(out.lowest[0].venue === "Beta Futures" && near(out.lowest[0].openInterestSharePct, 17.39) && out.lowest[0].percentile === 25 && out.lowest[0].annualizedPct === -21.9, "lowest venue first on the other side");
  ok(out.flags.join() === "wide-dispersion,funding-sign-split,concentrated-open-interest", `flags name the measured conditions (${out.flags.join()})`);
  ok(!("price" in out.highest[0]) && !JSON.stringify(out).includes("volume_24h") && ["fundingPct", "basisPct"].every((k) => !(k in out.highest[0])), "no upstream row, venue rate or venue basis is passed through");
  noSourceFigure("funding-screener (coin)", out);
  ok(/x 1095/.test(out.method) && /percentile/.test(out.method), "the answer states its formulas");

  const low = await h("funding-screener")({ coin: "ETH", minOpenInterestUsd: 100000, limit: 1 });
  ok(low.venues === 5 && low.highest.length === 1 && low.highest[0].venue === "Tiny Futures", "a lower floor admits the smaller venue; limit caps each side");
  ok(calls.length === 1, `one upstream read served both calls (${calls.length})`);

  const board = await h("funding-screener")({});
  ok(board.mode === "board" && board.coins.map((c) => c.coin).join() === "BTC,ETH" && board.coins[0].rank === 1, "board mode: coins with three venues or more, by open interest");
  ok(board.matched === 2 && board.returned === 2 && board.complete === true && board.venuesScreened === 9, "board says how many coins matched and how many it returned");
  ok(near(board.coins[0].dispersionPct, 0.002) && near(board.coins[0].openInterestSharePct, +(20 / 37.5 * 100).toFixed(2)), "board rows carry dispersion and the share of screened open interest");
  const byDisp = await h("funding-screener")({ sort: "dispersion", limit: 1 });
  ok(byDisp.coins.length === 1 && byDisp.coins[0].coin === "ETH" && byDisp.truncated === true, "board sorts by dispersion and marks a capped list");
  ok(calls.length === 1, "still one upstream read");

  // A computed answer is kept with its document: the same question again works nothing out, and
  // another question, or the same one over a document read again, is computed once.
  {
    reset();
    const c = __test.memoCounts;
    const one = await h("funding-screener")({});
    const two = await h("funding-screener")({});
    ok(c.computed === 1 && c.kept === 1 && two.cached === true && one.cached === false && JSON.stringify({ ...two, cached: false }) === JSON.stringify(one), `the board asked twice is computed once and reads the same (${c.computed} computed, ${c.kept} kept)`);
    const boardCoins = one.coins.length;
    one.coins.length = 0; two.coins.length = 0;
    const three = await h("funding-screener")({ limit: 10, sort: "open_interest", minOpenInterestUsd: "1000000" });
    ok(c.computed === 1 && c.kept === 2 && boardCoins > 0 && three.coins.length === boardCoins, "the same question spelled with its defaults is the kept answer, and a caller's edits to one answer reach no other");
    await h("funding-screener")({ sort: "funding" }); await h("funding-screener")({ coin: "ETH" }); await h("funding-screener")({ coin: "eth" });
    ok(c.computed === 3 && c.kept === 3, `another sort or a coin is computed once each (${c.computed} computed, ${c.kept} kept)`);
    clearCryptoMarketsCache();
    const fresh = await h("funding-screener")({});
    ok(c.computed === 4 && fresh.cached === false && calls.length === 2, "a document read again upstream is computed again");
    await throws(h("funding-screener")({ coin: "NOPE" }), 422, "a coin no venue lists, over the kept document");
    for (let k = 0; k < ANSWER_MEMO_MAX + 5; k++) await h("funding-screener")({ minOpenInterestUsd: 100000 + k });
    ok(__test.answerMemoSize() === ANSWER_MEMO_MAX && ANSWER_MEMO_MAX === 500, `the kept answers are bounded (${__test.answerMemoSize()})`);
    reset();
    await h("funding-screener")({ coin: "ETH" });
  }
  // The derivatives document is kept thirty minutes: a caller polling every minute reads it upstream twice an hour, not sixty times.
  {
    const realNow = Date.now, t0 = realNow();
    let polls = 0;
    for (let minute = 1; minute <= 60; minute++) { Date.now = () => t0 + minute * 60_000; await h("funding-screener")({ coin: "ETH" }); polls++; }
    Date.now = realNow;
    ok(polls === 60 && calls.length === 1 + 2, `sixty one-minute polls spend two upstream reads (${calls.length - 1})`);
    reset();
    await h("funding-screener")({ coin: "ETH" }); await h("funding-screener")({ coin: "eth", minOpenInterestUsd: 100000 }); await h("funding-screener")({ sort: "funding" });
    ok(calls.length === 1, "any coin, floor or sort is answered from the one kept document");
  }
  // The document is read in slices and never parsed whole: a body the size of the live one (about 12 MB)
  // is reduced with the event loop free between slices.
  {
    const big = [];
    for (let k = 0; big.length < 40_000; k++) big.push(perp(`Venue ${k % 90} "Pro" {x}`, `C${k}USDT`, `C${k % 400}`, (k % 7) / 100, 150_000 + k, 0.05, { price: "12345.678901", price_percentage_change_24h: 1.2345678, index: 12345.678, spread: 0.0001234, last_traded_at: 1763300000 + k, note: "a string with ] } [ { and a \\\" quote \\\\" }));
    const text = JSON.stringify(big);
    const whole = __test.reducePerps.fn(JSON.parse(text));
    let worst = 0, last = oursMs();
    const tick = setInterval(() => { const now = oursMs(); worst = Math.max(worst, now - last); last = now; }, 1);
    // Counted, not only timed: the largest text handed to JSON.parse, and how often the loop was yielded.
    const realParse = JSON.parse, realImmediate = globalThis.setImmediate;
    let largestParsed = 0, yields = 0;
    JSON.parse = (t, ...rest) => { largestParsed = Math.max(largestParsed, String(t).length); return realParse(t, ...rest); };
    globalThis.setImmediate = (fn, ...rest) => { yields++; return realImmediate(fn, ...rest); };
    const started = performance.now();
    const sliced = await __test.reducePerps.fromText(text);
    JSON.parse = realParse; globalThis.setImmediate = realImmediate;
    ok(largestParsed > 0 && largestParsed < 4096 && yields >= Math.floor(text.length / __test.LIST_SLICE_CHARS) - 1, `the body is never parsed whole: the largest text parsed is one row (${largestParsed} characters), and the loop is yielded once a slice (${yields} times)`);
    const took = performance.now() - started;
    worst = Math.max(worst, oursMs() - last); // a read that never yielded is one turn, ending here
    clearInterval(tick);
    ok(text.length > 11_000_000 && JSON.stringify(sliced) === JSON.stringify(whole) && sliced.rows.length === 40_000 && sliced.next === false, `a ${(text.length / 1e6).toFixed(1)} MB document read in slices reduces to the same rows as a whole parse (${sliced.length})`);
    console.log(`# sliced reduce of ${(text.length / 1e6).toFixed(1)} MB: ${took.toFixed(0)} ms in all, longest event-loop turn ${worst.toFixed(1)} ms`);
    const one = await __test.reducePerps.fromText(` \n[ ${JSON.stringify(DERIVATIVES[0])} , 7, "x", null, [1, {"a": 2}], ${JSON.stringify(DERIVATIVES[1])} ]\n`);
    ok(one.rows.length === 2 && one.rows[0][0] === "Alpha Futures" && one.rows[1][0] === "Beta Futures", "whitespace and non-object elements are passed over");
    for (const [badText, why] of [['{"a":1}', "an object"], ["", "an empty body"], ['[{"market":"x"', "a truncated list"], ["<html>", "a page"], ['[{"market":"x"}] trailing', "text after the list"]]) {
      let threw = false; try { await __test.reducePerps.fromText(badText); } catch { threw = true; }
      ok(threw, `${why} is refused, never read as an empty list`);
    }
    // The same through the tool: the upstream body goes to the sliced reader, never to one parse.
    reset();
    routes = [[path("/derivatives"), () => jsonRes(200, text)]];
    let largestInCall = 0;
    JSON.parse = (t, ...rest) => { largestInCall = Math.max(largestInCall, String(t).length); return realParse(t, ...rest); };
    const viaTool = await h("funding-screener")({ coin: "C7", minOpenInterestUsd: 100000 });
    JSON.parse = realParse;
    ok(viaTool.venues > 0 && largestInCall < 4096, `funding-screener reads the ${(text.length / 1e6).toFixed(1)} MB document without one whole parse (largest text parsed ${largestInCall} characters)`);
    reset();
    routes = [[path("/derivatives"), () => jsonRes(200, "<html>busy</html>")]];
    await throws(h("funding-screener")({ coin: "ETH" }), 502, "a derivatives body that is not a list");
    routes = [[path("/derivatives"), () => jsonRes(200, DERIVATIVES)]];
    reset();
  }
  await throws(h("funding-screener")({ coin: "DOGE" }), 422, "a ticker no venue lists", /DOGE/);
  await throws(h("funding-screener")({ coin: "E T H" }), 400, "a malformed ticker");
  await throws(h("funding-screener")({ coin: "ETH", minOpenInterestUsd: 10 }), 400, "a floor under the minimum");
  await throws(h("funding-screener")({ sort: "best" }), 400, "an unknown sort");
  await throws(h("funding-screener")({ coin: "ETH", limit: 26 }), 400, "limit above 25 in coin mode");
}

// ----------------------------------------------------------------------------
// funding-screener: venues that pay every one, four and eight hours stand on
// one basis, and a venue whose hours nobody states is never guessed at. Until
// 2026-12-31 every rate was read as an 8-hour one (an hourly venue came out
// eight times too small and the ranking compared unlike rates).
// ----------------------------------------------------------------------------
{
  __test.setDocHours(null);
  reset();
  routes = [[path("/derivatives"), () => jsonRes(200, [
    perp("Hyperliquid (Futures)", "BTC-USD", "BTC", 0.00125, 10_000_000),   // hourly: 0.01 per 8 hours
    perp("Binance (Futures)", "BTCUSDT", "BTC", 0.008, 20_000_000),
    perp("Bybit (Futures)", "BTCUSDT", "BTC", -0.002, 10_000_000),
    perp("Binance (Futures)", "BTCUSDC", "BTC", 0.9, 5_000_000),            // hours stated for the USDT contract only
    perp("Gate (Futures)", "BTC_USDT", "BTC", 0.7, 55_000_000),             // hours stated nowhere
    perp("Binance (Futures)", "ALTUSDT", "ALT", 0.004, 6_000_000),          // 4-hour: 0.008
    perp("Bybit (Futures)", "ALTUSDT", "ALT", 0.004, 2_000_000),            // the source names no hours
    perp("dYdX Chain", "ALT-USD", "ALT", 0.0005, 2_000_000),                // hourly: 0.004
    perp("Deribit", "ALT_USDC-PERPETUAL", "ALT", 0.002, 2_000_000),         // 8-hour
    perp("Binance (Futures)", "1000DOGUSDT", "1000DOG", 0.01, 3_000_000),   // Hyperliquid's kDOG, 4-hour: 0.02
    perp("Gate (Futures)", "LONE_USDT", "LONE", 0.01, 3_000_000),
    perp("OKX (Futures)", "THREE-USDT", "THREE", 0.01, 3_000_000), perp("Gate (Futures)", "THREE_USDT", "THREE", 0.01, 3_000_000), perp("MEXC (Futures)", "THREE_USDT", "THREE", 0.01, 3_000_000),
  ])]];
  const btc = await h("funding-screener")({ coin: "BTC", limit: 25 });
  const of = (venue) => btc.highest.find((r) => r.venue === venue);
  ok(near(of("Hyperliquid (Futures)")?.annualizedPct, 10.95) && of("Hyperliquid (Futures)").rateHours === 1 && of("Hyperliquid (Futures)").rateHoursFrom === "venue documentation", `an hourly venue is annualized from its hourly rate (${of("Hyperliquid (Futures)")?.annualizedPct})`);
  ok(btc.highest.map((r) => r.venue).join() === "Hyperliquid (Futures),Binance (Futures),Bybit (Futures)", `the ranking compares 8-hour rates (${btc.highest.map((r) => r.venue).join()})`);
  ok(of("Binance (Futures)").rateHours === 8 && of("Binance (Futures)").rateHoursFrom === "Hyperliquid API", "a venue's hours and who states them are answered");
  ok(near(btc.funding.oiWeightedPct, 0.006) && near(btc.funding.medianPct, 0.008) && near(btc.funding.dispersionPct, 0.012) && near(btc.funding.annualizedMedianPct, 8.76), `mean, median and spread are over 8-hour rates (${JSON.stringify(btc.funding)})`);
  ok(btc.venues === 5 && btc.funding.coverage.venues === 3 && btc.funding.coverage.openInterestSharePct === 40 && btc.flags.includes("partial-coverage"), "the answer says how much of the open interest its figures cover");
  ok(btc.hoursUnknown.venues === 2 && btc.hoursUnknown.openInterestSharePct === 60 && btc.hoursUnknown.largest.map((r) => `${r.venue} ${r.symbol}`).join() === "Gate (Futures) BTC_USDT,Binance (Futures) BTCUSDC" && !btc.hoursUnknown.largest.some((r) => "annualizedPct" in r), "a venue with no stated hours is named, given no rate and kept out of every combined figure");
  noSourceFigure("funding-screener (hours)", btc);
  const alt = await h("funding-screener")({ coin: "ALT" });
  ok(alt.funding.coverage.venues === 3 && near(alt.funding.medianPct, 0.004) && alt.highest[0].venue === "Binance (Futures)" && alt.highest[0].rateHours === 4 && near(alt.highest[0].annualizedPct, 8.76), `a 4-hour contract is doubled to 8 hours, and one with no figure is unknown (${JSON.stringify(alt.funding)})`);
  const dog = await h("funding-screener")({ coin: "1000DOG" });
  ok(near(dog.funding.medianPct, 0.02), "a thousand-unit contract is matched to its name on the source that states the hours");
  await throws(h("funding-screener")({ coin: "LONE" }), 422, "a coin on no venue with stated hours is refused before any charge", /No source here states/);
  // The source of the two venues' hours cannot be read, and no copy is kept: the others still compare, and the answer says so.
  {
    const kept = __test.memoCounts.kept, computed = __test.memoCounts.computed;
    __hlShared.clear(); hoursDown = true;
    const part = await h("funding-screener")({ coin: "BTC", limit: 25 });
    ok(part.hoursSource?.read === false && /could not be read for this answer/.test(part.hoursSource.note) && part.highest.map((r) => r.venue).join() === "Hyperliquid (Futures)" && part.hoursUnknown.venues === 4 && part.funding.coverage.venues === 1 && part.venues === 5, `the hours source down: the call answers, with Binance and Bybit counted under hoursUnknown and the reason in words (${JSON.stringify(part.hoursSource)}, ${part.hoursUnknown.venues} unknown)`);
    await throws(h("funding-screener")({ coin: "1000DOG" }), 502, "the hours source down and no other venue for the coin: refused, so nothing is charged", /Hyperliquid/);
    await throws(h("funding-screener")({ sort: "funding" }), 502, "the hours source down and no coin left with three venues: the board is refused, so nothing is charged", /Hyperliquid/);
    await throws(h("funding-screener")({ coin: "NOSUCH" }), 422, "a ticker no venue lists is still the caller's to fix", /NOSUCH/);
    ok(__test.memoCounts.kept === kept && __test.memoCounts.computed === computed, "an answer without that source is not kept");
    hoursDown = false; __hlShared.clear();
    const whole = await h("funding-screener")({ coin: "BTC", limit: 25 });
    ok(!("hoursSource" in whole) && whole.funding.coverage.venues === 3, "once the source answers, so does the whole comparison, with no such note");
  }
  const board = await h("funding-screener")({ sort: "funding" });
  ok(board.coins.map((c) => c.coin).join() === "ALT,BTC" || board.coins.map((c) => c.coin).join() === "BTC,ALT", `the board lists coins with three venues on one basis (${board.coins.map((c) => c.coin).join()})`);
  ok(board.coinsLeftOut.count === 1 && board.coins.every((c) => c.coverage.venues === 3) && board.unit === "percent per 8 hours", `and counts the coins it leaves out (${JSON.stringify(board.coinsLeftOut)})`);
  __test.setDocHours(() => 8);
}

// ----------------------------------------------------------------------------
// funding-screener reads the paged derivatives list: pages in descending open
// interest, read until one holds a ticker under the floor, the list ends, or
// the page cap is reached (then the answer is marked partial).
// ----------------------------------------------------------------------------
{
  reset();
  // Three pages of 250 tickers in descending open interest, a fourth behind them.
  const filler = (page, n, hi, lo) => Array.from({ length: n }, (_, k) => perp(`Filler ${page}-${k}`, `F${page}X${k}`, `F${page}X${k}`, 0.001, hi - ((hi - lo) * k) / Math.max(1, n - 1)));
  const P1 = [perp("A Perps", "BTCUSDT", "BTC", 0.01, 60_000_000), perp("B Perps", "BTC-PERP", "BTC", 0.02, 59_000_000), perp("C Perps", "BTC_USDT", "BTC", 0.03, 58_000_000), ...filler(1, 247, 57_000_000, 20_000_000)];
  const P2 = [perp("D Perps", "BTCUSD", "BTC", 0.04, 15_000_000), perp("A Perps", "ETHUSDT", "ETH", 0.01, 14_000_000), perp("B Perps", "ETH-PERP", "ETH", 0.02, 13_000_000), perp("C Perps", "ETH_USDT", "ETH", 0.03, 12_000_000), ...filler(2, 246, 11_000_000, 2_000_000)];
  const P3 = [perp("E Perps", "BTCUSDC", "BTC", 0.05, 1_200_000), perp("F Perps", "BTCUSDC", "BTC", 0.5, 800_000), ...filler(3, 248, 700_000, 50_000)];
  const P4 = filler(4, 250, 49_000, 1_000);
  const PAGES = [P1, P2, P3, P4];
  routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes(PAGES[n - 1] || [], { next: n < PAGES.length, page: n, last: PAGES.length }); }]];
  const derivReads = () => calls.filter((c) => c.url.pathname === "/api/v3/derivatives");
  ok(P1.length === 250 && P2.length === 250 && P3.length === 250, "control: the fixture's first three pages are full");

  const board = await h("funding-screener")({ minOpenInterestUsd: 1_000_000 });
  const btcRow = board.coins.find((c) => c.coin === "BTC");
  ok(board.venuesScreened === 250 + 250 + 1 && btcRow?.venues === 5 && board.coins.some((c) => c.coin === "ETH"), `the board counts the venues on later pages (${board.venuesScreened} screened, BTC on ${btcRow?.venues} venues, ETH from page 2 alone)`);
  ok(derivReads().length === 3 && derivReads().every((c, k) => c.url.searchParams.get("page") === String(k + 1) && c.url.searchParams.get("per_page") === "250"), `reading pages 1-3 at 250 a page and stopping at the page that falls under the floor (${derivReads().map((c) => c.url.search).join(" ")})`);
  ok(board.scan?.pagesRead === 3 && board.scan.stoppedBy === "floor" && board.scan.complete === true && board.complete === true && !("openInterestReachedUsd" in board.scan), `a scan that reaches the floor is complete (${JSON.stringify(board.scan)})`);

  const btc = await h("funding-screener")({ coin: "BTC" });
  ok(btc.venues === 5 && btc.complete === true && btc.truncated === false && derivReads().length === 3, `coin mode counts the venues from every page read, from the kept pages (${btc.venues} venues, ${derivReads().length} reads)`);
  const again = await h("funding-screener")({ minOpenInterestUsd: 1_000_000 });
  ok(again.cached === true && derivReads().length === 3 && JSON.stringify({ ...again, cached: false }) === JSON.stringify(board), "one kept entry per page serves a repeat inside the window with no read");
  ok(board.coins.every((c) => !("openInterestUsd" in c)), "no venue's open interest is answered");

  // A higher floor stops sooner; a deeper floor reads only the pages it adds.
  reset();
  const high = await h("funding-screener")({ coin: "BTC", minOpenInterestUsd: 5_000_000 });
  ok(high.venues === 4 && derivReads().length === 2 && high.scan.stoppedBy === "floor", `a $5M floor stops at page 2, whose lowest ticker is under it (${derivReads().length} reads, ${high.venues} venues)`);
  const deep = await h("funding-screener")({ coin: "BTC", minOpenInterestUsd: 100_000 });
  ok(deep.venues === 6 && derivReads().length === 3 && deep.scan.pagesRead === 3, `the $100k floor reads page 3 only, the first two from the window's entries (${derivReads().length} reads)`);

  // The list's end: a page whose link names no next page ends the reading.
  reset();
  routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes(n === 1 ? P1 : P2, { next: n < 2, page: n, last: 2 }); }]];
  const ended = await h("funding-screener")({ coin: "BTC", minOpenInterestUsd: 1_000_000 });
  ok(ended.scan.stoppedBy === "last-page" && ended.scan.complete === true && derivReads().length === 2 && ended.venues === 4, `the last page ends the reading (${ended.scan.stoppedBy}, ${derivReads().length} reads)`);

  // A ticker that moved across a page edge between reads is counted once.
  reset();
  routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes(n === 1 ? P1 : [P1[2], ...P2.slice(1)], { next: n < 2, page: n, last: 2 }); }]];
  const dup = await h("funding-screener")({ coin: "BTC" });
  ok(dup.venues === 3, `a venue on two pages is one venue (${dup.venues})`);

  // The page cap: every page full and above the floor. The answer is marked
  // partial in fields and names the open interest the reading reached.
  reset();
  routes = [[path("/derivatives"), (u) => pagedRes(fullPage(Number(u.searchParams.get("page") || 1)), { next: true })]];
  const capped = await h("funding-screener")({ minOpenInterestUsd: 100_000 });
  ok(derivReads().length === FUNDING_PAGE_CAP && capped.scan.pagesRead === FUNDING_PAGE_CAP && capped.scan.stoppedBy === "page-cap", `the cap stops the reading at ${FUNDING_PAGE_CAP} pages (${derivReads().length} reads)`);
  ok(capped.scan.complete === false && capped.complete === false && capped.truncated === true && typeof capped.scan.openInterestReachedUsd === "number" && capped.scan.openInterestReachedUsd >= 100_000, `a capped board is partial in fields and names the open interest reached (${JSON.stringify(capped.scan)})`);
  const cappedCoin = await h("funding-screener")({ coin: "C1", minOpenInterestUsd: 100_000 });
  ok(cappedCoin.complete === false && cappedCoin.truncated === true && cappedCoin.scan.stoppedBy === "page-cap" && derivReads().length === FUNDING_PAGE_CAP, "a capped coin answer is partial too, from the kept pages");
  await throws(h("funding-screener")({ coin: "NOPE", minOpenInterestUsd: 100_000 }), 422, "a coin missing from a capped scan names how far the reading went", /among the venues read \(down to about \$\d+/);

  // A later page that cannot be read ends the reading with what was read; the first page's failure is the call's.
  reset();
  routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return n === 1 ? pagedRes(P1, { next: true }) : jsonRes(500, "x"); }]];
  const broken = await h("funding-screener")({ coin: "BTC" });
  ok(broken.venues === 3 && broken.scan.stoppedBy === "upstream" && broken.complete === false, `a failed later page leaves a partial answer (${broken.scan.stoppedBy})`);
  // The unread share (src/unread-share.js): on an x402 exact payment the
  // pages of the cap the scan did not read are owed back, in fields; an
  // unpaid call (above) owes nothing.
  {
    const { __test: unreadTest } = await import("../src/unread-share.js");
    const prevCharge = unreadTest.setChargeOf(async (list) => list);
    const hdr = { "payment-signature": "e30" };
    const paidReq = { headers: hdr, header: (n) => hdr[String(n).toLowerCase()] };
    reset();
    routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return n === 1 ? pagedRes(P1, { next: true }) : jsonRes(500, "x"); }]];
    const owed = await h("funding-screener")({ coin: "BTC" }, paidReq);
    const want = Math.round(0.005 * (FUNDING_PAGE_CAP - 1) / FUNDING_PAGE_CAP * 1e6) / 1e6;
    ok(owed.unreadShare?.read === 1 && owed.unreadShare.of === FUNDING_PAGE_CAP && owed.unreadShare.unit === "pages" && owed.payment === "exact" && Math.abs(owed.owedUsd - want) < 1e-9 && owed.refund === "owed" && typeof owed.refundStatusUrl === "string" && paidReq.__onSettled?.length === 1,
      `a partial scan on a paid call owes back the unread pages (1 of ${FUNDING_PAGE_CAP} read, owed ${owed.owedUsd})`);
    ok(broken.owedUsd === 0 && broken.payment === "none" && !("refund" in broken) && broken.unreadShare?.read === 1, "control: the unpaid partial answer states the share read and owes nothing");
    unreadTest.setChargeOf(prevCharge);
  }
  reset();
  routes = [[path("/derivatives"), () => jsonRes(500, "x")]];
  await throws(h("funding-screener")({ coin: "BTC" }), 502, "the first page failing is the call's failure");

  // Our own limiter refusing a later page (the minute bucket here) is told apart from the upstream failing.
  reset();
  routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes(PAGES[n - 1] || [], { next: n < PAGES.length, page: n, last: PAGES.length }); }]];
  process.env.COINGECKO_MAX_PER_MIN = "2";
  const limited = await h("funding-screener")({ coin: "BTC" });
  delete process.env.COINGECKO_MAX_PER_MIN; resetCgRateLimit();
  ok(limited.scan.stoppedBy === "read-limit" && limited.complete === false && derivReads().length === 2 && limited.venues === 4, `this server's own read limit ends the reading as read-limit, not upstream (${limited.scan.stoppedBy}, ${derivReads().length} reads)`);

  // The deadline: a page after the first is not started without room in the budget.
  reset();
  process.env.UPSTREAM_HANDLER_BUDGET_MS = "2000";
  const late = await h("funding-screener")({ coin: "BTC" });
  const lateBoard = await h("funding-screener")({});
  delete process.env.UPSTREAM_HANDLER_BUDGET_MS;
  ok(late.scan.stoppedBy === "deadline" && late.complete === false && late.scan.pagesRead === 1 && derivReads().length === 1 && lateBoard.scan.stoppedBy === "deadline", `a spent budget stops before page 2 (${late.scan.stoppedBy}, ${derivReads().length} reads)`);
  // The same pages ending for another reason are another answer, in both modes (the kept answer's key names how the scan ended).
  routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return n === 1 ? pagedRes(P1, { next: true }) : jsonRes(500, "x"); }]];
  const failedCoin = await h("funding-screener")({ coin: "BTC" });
  const failedBoard = await h("funding-screener")({});
  ok(failedCoin.scan.stoppedBy === "upstream" && failedBoard.scan.stoppedBy === "upstream", `over the same kept page, an upstream stop is not answered as the earlier deadline stop (${failedCoin.scan.stoppedBy}, ${failedBoard.scan.stoppedBy})`);

  // The list holds the perpetuals first, then the dated futures: a page that turns
  // to futures ends the scan, complete for perpetuals, whatever the futures' open interest.
  reset();
  const fut = (k, oi) => perp(`Fut ${k}`, `FUT${k}`, "BTC", 0.01, oi, 0.05, { contract_type: "futures" });
  const Q2 = [...filler(5, 100, 3_000_000, 2_000_000), perp("G Perps", "BTCG", "BTC", 0.02, 1_900_000), ...Array.from({ length: 148 }, (_, k) => fut(k, 60_000_000 - k * 10_000)), fut(148, 1_500_000)];
  const Q3 = Array.from({ length: 250 }, (_, k) => fut(200 + k, 30_000_000 - k * 10_000));
  routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes([P1, Q2, Q3][n - 1] || [], { next: true, page: n }); }]];
  const perpsEnd = await h("funding-screener")({ coin: "BTC" });
  ok(perpsEnd.scan.stoppedBy === "perpetuals-end" && perpsEnd.complete === true && derivReads().length === 2 && perpsEnd.venues === 4, `the page where the futures begin ends the reading, complete (${perpsEnd.scan.stoppedBy}, ${derivReads().length} reads, ${perpsEnd.venues} venues)`);
  ok(__test.reducePerps.fn(Q2).lowestOi === 1_900_000, "a page's lowest open interest is its perpetuals' (the futures after them are not the floor)");

  // All the pages of one scan belong to page 1's window: once page 1 is read
  // again, a later page kept from the earlier window is read again too.
  {
    reset();
    routes = [[path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes(PAGES[n - 1] || [], { next: n < PAGES.length, page: n, last: PAGES.length }); }]];
    const realNow = Date.now, t0 = realNow(), at = (m) => { Date.now = () => t0 + m * 60_000; };
    try {
      at(0); await h("funding-screener")({ coin: "BTC", minOpenInterestUsd: 5_000_000 });   // pages 1-2
      at(20); await h("funding-screener")({ coin: "BTC" });                                  // page 3, inside page 1's window
      const at20 = derivReads().length;
      at(29); await h("funding-screener")({ coin: "BTC" });
      const at29 = derivReads().length;
      at(31); const fresh = await h("funding-screener")({ coin: "BTC" });
      const at31 = derivReads().length;
      ok(at20 === 3 && at29 === 3, `page 3 read at minute 20 is kept to the end of page 1's window (${at20}, ${at29} reads)`);
      ok(at31 === 6 && fresh.scan.complete === true, `after page 1's window every page of the scan is read again, page 3 included (${at31 - at29} reads at minute 31)`);
    } finally { Date.now = realNow; }
  }

  // Page 1 read again inside the window (its entry left the bounded cache first,
  // the oldest of the scan): the later pages kept from the earlier window are
  // not joined to it.
  {
    reset();
    routes = [
      [path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes(PAGES[n - 1] || [], { next: n < PAGES.length, page: n, last: PAGES.length }); }],
      [(u) => u.pathname.startsWith("/api/v3/filler/"), () => jsonRes(200, { ok: 1 })],
    ];
    const fill = async (from, n) => { for (let k = from; k < from + n; k++) { resetCgRateLimit(); await cgGet(`/filler/${k}`, {}, 60 * 60_000); } };
    await h("funding-screener")({ coin: "BTC", minOpenInterestUsd: 5_000_000 }); // pages 1-2
    await fill(0, 10);
    await h("funding-screener")({ coin: "BTC" });                                 // page 3, later
    ok(derivReads().length === 3, "control: the scan read pages 1-3, page 3 after other entries");
    // 13 entries; 243 more fill the cache (256) and one more pushes out the oldest: page 1.
    await fill(10, 244);
    const before = derivReads().length;
    const rejoined = await h("funding-screener")({ coin: "BTC" });
    ok(derivReads().length - before === 3 && rejoined.scan.complete === true, `page 1 read again starts a new window: page 3, still kept from the earlier one, is read again with it (${derivReads().length - before} reads)`);
  }

  // An unconfirmed coin: while the unsettled share has room it is read as asked;
  // once the share is full, a coin neither on page 1 nor named in the coin list
  // is answered from page 1 alone (one read a window), and a real coin is still read.
  {
    reset();
    const SYMS = [{ id: "bitcoin", symbol: "btc" }, { id: "deep-coin", symbol: "deepc" }];
    const D3 = [perp("E Perps", "DEEPCUSDT", "DEEPC", 0.01, 1_500_000), perp("F Perps", "DEEPC-PERP", "DEEPC", 0.02, 1_400_000), perp("NS Perps", "NOSYM", "NOSYMBOL", 0.01, 1_300_000), ...filler(6, 247, 1_200_000, 50_000)];
    const GP = [P1, P2, D3];
    routes = [
      [path("/derivatives"), (u) => { const n = Number(u.searchParams.get("page") || 1); return pagedRes(GP[n - 1] || [], { next: n < GP.length, page: n, last: GP.length }); }],
      [path("/coins/list"), () => jsonRes(200, SYMS)],
    ];
    const listReads = () => calls.filter((c) => c.url.pathname === "/api/v3/coins/list").length;
    await throws(h("funding-screener")({ coin: "ZZQQ" }), 422, "keyless (room to read): an unknown coin is read to the floor as before");
    ok(derivReads().length === 3 && listReads() === 0, `with room in the share, no list is read and the pages are read as asked (${derivReads().length} pages)`);
    reset();
    process.env.COINGECKO_API_KEY = "placeholder-not-a-key"; process.env.COINGECKO_UNSETTLED_SHARE = "0"; process.env.COINGECKO_DAILY_MAX = "1000";
    try {
      await throws(h("funding-screener")({ coin: "ZZQQ" }), 422, "share full: an unknown coin", /among the venues read/);
      ok(derivReads().length === 1 && listReads() === 1, `share full: an unknown coin costs page 1 and the coin list (${derivReads().length} page, ${listReads()} list)`);
      await throws(h("funding-screener")({ coin: "ZZQQ" }), 422, "share full: the same unknown coin again");
      await throws(h("funding-screener")({ coin: "QQZZ" }), 422, "share full: another unknown coin");
      ok(derivReads().length === 1 && listReads() === 1, `and the next unknown coins in the window read nothing (${derivReads().length}, ${listReads()})`);
      const btcKnown = await h("funding-screener")({ coin: "BTC" });
      ok(btcKnown.venues === 4 && btcKnown.scan.stoppedBy === "floor" && derivReads().length === 3, `share full: a coin on page 1 is read to the floor (${btcKnown.venues} venues, ${derivReads().length} pages)`);
      reset();
      const deep = await h("funding-screener")({ coin: "DEEPC" });
      ok(deep.venues === 2 && deep.complete === true && derivReads().length === 3 && listReads() === 1, `share full: a real coin the list names is read to the floor though it is not on page 1 (${deep.venues} venues)`);
    } finally { delete process.env.COINGECKO_API_KEY; delete process.env.COINGECKO_UNSETTLED_SHARE; delete process.env.COINGECKO_DAILY_MAX; resetCgRateLimit(); }
  }

  // A hostile link header (64 KB of "<" with no ">") is read in linear time.
  {
    const t250 = JSON.stringify(P1);
    const evil = { get: (k) => (k.toLowerCase() === "link" ? "<".repeat(65_536) : null) };
    const t1 = performance.now();
    const pg = await __test.reducePerps.fromText(t250, evil);
    const took = performance.now() - t1;
    ok(pg.next === false && took < 150, `a 64 KB link header of "<" is read in ${took.toFixed(0)} ms and names no next page`);
  }
  // The link header: rel="next" decides, and an upstream that did not page is the whole list.
  {
    const hdr = (link) => ({ get: (k) => (k.toLowerCase() === "link" ? link : null) });
    const t250 = JSON.stringify(P1);
    ok((await __test.reducePerps.fromText(t250, hdr('<https://x/?page=2>; rel="next", <https://x/?page=9>; rel="last"'))).next === true, "a link naming rel=next is a next page");
    ok((await __test.reducePerps.fromText(t250, hdr('<https://x/?page=1>; rel="first", <https://x/?page=8>; rel="prev"'))).next === false, "a link without rel=next is the last page, even when the page is full");
    ok((await __test.reducePerps.fromText(t250, hdr('<https://x/?page=1>; rel="prev next"'))).next === true && (await __test.reducePerps.fromText(t250, hdr('<https://x/?page=2>; type="application/json"; rel=next'))).next === true, "rel is a space-separated token list, wherever it sits among the link's parameters");
    ok((await __test.reducePerps.fromText(t250, hdr('<https://x/?rel=next>; rel="last", <https://x/?p=2>; rel="nextish"'))).next === false, "rel=next inside a URL, or a token that only starts with next, is no next page");
    ok((await __test.reducePerps.fromText(JSON.stringify([...P1, ...P2]), hdr('<https://x/?page=2>; rel="next"'))).next === false, "a page holding more than 250 tickers is an upstream that did not page: the whole list");
    ok(__test.edgeOf(833_360.39) === 830_000 && __test.edgeOf(1_016_371) === 1_000_000 && __test.edgeOf(null) === null, "the open interest reached is stated at two significant figures, rounded down");
  }
  routes = [[path("/derivatives"), () => jsonRes(200, DERIVATIVES)]];
  reset();
}

// ----------------------------------------------------------------------------
// stablecoin-depeg-watch
// ----------------------------------------------------------------------------
const flat = (p, n = 168) => Array.from({ length: n }, () => p);
const coin = (id, symbol, price, cap, hi, lo, series) => ({ id, symbol, name: symbol.toUpperCase(), current_price: price, market_cap: cap, high_24h: hi, low_24h: lo, sparkline_in_7d: { price: series } });
const STABLES = [
  coin("tether", "usdt", 0.9995, 150e9, 1.0002, 0.9991, flat(1.0)),
  coin("example-usd", "xusd", 0.99, 2e9, 0.999, 0.985, [...flat(1.0, 160), ...flat(0.98, 8)]), // off peg now, 24h and 7d
  coin("wobble-usd", "wusd", 1.0001, 1e9, 1.001, 0.9999, [...flat(1.0, 100), 0.97, ...flat(1.0, 67)]), // on peg now, off in the week
  coin("broken-usd", "busd2", 0.7, 5e8, 0.72, 0.69, [...flat(1.0, 120), ...flat(0.75, 48)]),   // median still $1: assessed, depegged
  coin("euro-coin", "xeur", 1.09, 4e8, 1.1, 1.08, flat(1.09)),                                  // another currency: not assessed
  coin("no-series", "nusd", 1.001, 3e8, 1.002, 1.0, []),                                        // no 7-day series: judged on the price
  coin("small-usd", "susd", 0.95, 5e7, 0.96, 0.94, flat(1.0)),                                  // under the default floor
  coin("spike-usd", "kusd", 1.0, 6e8, 1.004925, 0.9999, [...flat(1.0, 100), 0.996136, ...flat(1.0, 67)]), // a 24h wick the hourly 7-day series missed
  coin("now-usd", "qusd", 0.99, 7e8, 0.9995, 0.9992, flat(0.9993)),                             // a price now outside both ranges
];
routes = [[(u) => u.pathname === "/api/v3/coins/markets" && u.searchParams.get("category") === "stablecoins", () => jsonRes(200, STABLES)]];
reset();
{
  const out = await h("stablecoin-depeg-watch")({});
  ok(calls.length === 1 && calls[0].url.searchParams.get("sparkline") === "true" && calls[0].url.searchParams.get("per_page") === "250", "one read of the stablecoin page with its 7-day series");
  ok(out.minMarketCapUsd === 100_000_000 && out.thresholdBps === 50 && out.screened === 8 && out.assessed === 7, "the floor leaves eight, seven of them USD-pegged");
  ok(out.notAssessed.count === 1 && out.notAssessed.coins[0].symbol === "XEUR" && near(out.notAssessed.coins[0].distanceFromUsdPct, 9) && /2% from \$1/.test(out.notAssessed.reason), "the non-USD coin is listed apart, with its distance and the rule");
  const by = Object.fromEntries(out.coins.map((c) => [c.symbol, c]));
  ok(near(by.XUSD.deviationBps, -100) && near(by.XUSD.maxDeviation24hBps, 150) && near(by.XUSD.maxDeviation7dBps, 200) && by.XUSD.status === "stressed" && by.XUSD.flags.length === 3, "deviation now, over 24 hours and over 7 days, with all three flags");
  ok(near(by.WUSD.deviationBps, 1) && near(by.WUSD.maxDeviation7dBps, 300) && by.WUSD.flags.join() === "off-peg-7d" && by.WUSD.status === "on-peg", "a coin on peg now carries only the 7-day flag");
  ok(near(by.BUSD2.deviationBps, -3000) && by.BUSD2.status === "depegged", "a coin that lost its peg inside the week is assessed, not dropped");
  ok(by.NUSD.maxDeviation7dBps === null && by.NUSD.flags.length === 0, "no 7-day series reads null, never a perfect peg");
  // The 7 days include the last 24 hours, and the 24 hours include now: a wider window never reads a smaller worst deviation.
  ok(near(by.KUSD.maxDeviation24hBps, 49.25) && near(by.KUSD.maxDeviation7dBps, 49.25), `a 24h wick wider than the 7-day series is the 7-day worst too (24h ${by.KUSD.maxDeviation24hBps}, 7d ${by.KUSD.maxDeviation7dBps})`);
  ok(near(by.QUSD.deviationBps, -100) && near(by.QUSD.maxDeviation24hBps, 100) && near(by.QUSD.maxDeviation7dBps, 100) && by.QUSD.flags.length === 3, `a price now outside both ranges is the worst of each (24h ${by.QUSD.maxDeviation24hBps}, 7d ${by.QUSD.maxDeviation7dBps})`);
  ok(out.coins.every((c) => c.maxDeviation24hBps === null || (c.maxDeviation24hBps >= Math.abs(c.deviationBps) - 1e-9 && (c.maxDeviation7dBps === null || c.maxDeviation7dBps >= c.maxDeviation24hBps))), "for every coin: now <= worst over 24 hours <= worst over 7 days");
  ok(out.coins[0].symbol === "BUSD2" && out.coins[1].symbol === "XUSD" && out.coins[0].rank === 1 && out.coins.at(-1).flags.length === 0, "flagged coins first, widest deviation first");
  ok(out.flaggedCount === 4 && out.worstNow.symbol === "BUSD2", "flagged count and the worst deviation now");
  const capAll = 150e9 + 2e9 + 1e9 + 5e8 + 3e8 + 6e8 + 7e8;
  ok(near(out.onPegMarketCapSharePct, +(((150e9 + 1e9 + 3e8 + 6e8) / capAll) * 100).toFixed(2)) && near(by.USDT.marketCapSharePct, +((150e9 / capAll) * 100).toFixed(2)), "share of watched market cap on peg, and each coin's share");
  ok(out.matched === 7 && out.returned === 7 && out.complete === true && !("coverage" in out), "list fields say the answer is whole");
  ok(!JSON.stringify(out).includes("sparkline") && !("price" in by.USDT) && !("marketCap" in by.USDT), "no upstream row or series is passed through");
  noSourceFigure("stablecoin-depeg-watch", out);

  const wide = await h("stablecoin-depeg-watch")({ minMarketCapUsd: 1000000, thresholdBps: 400, limit: 2 });
  ok(wide.screened === 9 && wide.assessed === 8 && wide.coins.length === 2 && wide.truncated === true && wide.matched === 8, "a lower floor and a cap: the list says it is partial");
  ok(wide.flaggedCount === 2 && wide.coins.map((c) => c.symbol).join() === "BUSD2,SUSD", "a wider threshold flags only the widest deviations");
  ok(calls.length === 1, "the second answer came from the cached reduced document");
  await throws(h("stablecoin-depeg-watch")({ minMarketCapUsd: 5 }), 400, "a floor under the minimum", /minMarketCapUsd/);
  await throws(h("stablecoin-depeg-watch")({ thresholdBps: 0 }), 400, "a zero threshold");
  await throws(h("stablecoin-depeg-watch")({ limit: 101 }), 400, "limit above 100");

  // A full page whose smallest row is still above the floor says what it did not read.
  reset();
  routes = [[(u) => u.pathname === "/api/v3/coins/markets", () => jsonRes(200, Array.from({ length: 250 }, (_, k) => coin(`c${k}`, `c${k}`, 1, 9e9 - k * 1e6, 1, 1, flat(1))))]];
  const full = await h("stablecoin-depeg-watch")({ limit: 1 });
  ok(typeof full.coverage === "string" && /250 largest/.test(full.coverage), "a floor below the page's last row states the coverage");
}

// ----------------------------------------------------------------------------
// exchange-spread
// ----------------------------------------------------------------------------
const tick = (id, name, target, usd, vol, extra = {}) => ({ base: "ETH", target, market: { name, identifier: id }, converted_last: { usd }, converted_volume: { usd: vol }, bid_ask_spread_percentage: 0.02, is_stale: false, is_anomaly: false, ...extra });
const TICKERS = { name: "Ethereum", tickers: [
  tick("a", "Venue A", "USDC", 1500, 10),                 // Venue A's smaller market, listed first: not used
  tick("a", "Venue A", "USDT", 1000, 500),
  tick("b", "Venue B", "USDT", 1001, 300),
  tick("c", "Venue C", "USD", 999, 100),
  tick("d", "Venue D", "USDC", 1000.5, 60, { bid_ask_spread_percentage: 0.9 }),
  tick("e", "Venue E", "USDT", 1020, 40),                 // 200 bps above the median
  tick("f", "Venue F", "USDT", 900, 999, { is_stale: true }),
  tick("g", "Venue G", "USDT", 2000, 999, { is_anomaly: true }),
  tick("h", "Venue H", "USDT", null, 5),                  // no price
] };
// The coin's own document, asked for its tickers alone: the paged ticker list
// (/coins/{id}/tickers) is never read.
const coinTickers = (id) => (u) => u.pathname === `/api/v3/coins/${id}` && u.searchParams.get("tickers") === "true" && u.searchParams.get("market_data") === "false";
routes = [[coinTickers("ethereum"), () => jsonRes(200, { ...TICKERS, description: { en: "a long text the tool never reads" } })], [coinTickers("solo"), () => jsonRes(200, { name: "Solo", tickers: [tick("a", "Venue A", "USDT", 5, 1)] })]];
reset();
{
  const out = await h("exchange-spread")({ coin: "Ethereum" });
  ok(calls.length === 1 && calls[0].url.pathname === "/api/v3/coins/ethereum" && calls[0].url.searchParams.get("tickers") === "true" && calls[0].url.searchParams.get("localization") === "false" && !calls.some((c) => /\/tickers$/.test(c.url.pathname)), "one read: the coin's own document with its 100 largest tickers, never the paged ticker list");
  ok(out.coin === "ethereum" && out.name === "Ethereum" && out.venuesCompared === 5 && out.excluded.stale === 1 && out.excluded.anomalous === 1, "five venues compared; stale and anomalous tickers counted and left out");
  ok(!("medianPriceUsd" in out) && !("volumeWeightedPriceUsd" in out), "no venue or median price is answered");
  const by = Object.fromEntries(out.venues.map((v) => [v.venue, v]));
  ok(near(by["Venue E"].deviationBps, +(((1020 - 1000.5) / 1000.5) * 1e4).toFixed(2)) && by["Venue E"].flags.includes("outlier") && by["Venue E"].rank === 1 && by["Venue E"].pricePercentile === 100, "the widest venue ranks first, is flagged an outlier and prices highest");
  ok(near(by["Venue A"].deviationBps, +(((1000 - 1000.5) / 1000.5) * 1e4).toFixed(2)) && by["Venue A"].pair === "ETH/USDT" && near(by["Venue A"].volumeSharePct, 50), "Venue A is read on its largest market (the median is over one market per venue), with its share of volume");
  ok(by["Venue D"].flags.join() === "wide-quote" && by["Venue D"].quoteWidthVsMedian === 45 && by["Venue A"].quoteWidthVsMedian === 1 && !("bidAskPct" in by["Venue D"]) && out.spread.medianBidAskPct === 0.02, "a quoted spread above 0.5% is flagged, and each quote is measured against the median quote");
  ok(out.highest.venue === "Venue E" && out.lowest.venue === "Venue C" && by["Venue C"].pricePercentile === 20 && near(out.spread.highLowBps, +(((1020 - 999) / 1000.5) * 1e4).toFixed(2)), "highest, lowest and the high-to-low spread");
  ok(near(out.volumeWeightedVsMedianBps, +((((1000 * 500 + 1001 * 300 + 999 * 100 + 1000.5 * 60 + 1020 * 40) / 1000 - 1000.5) / 1000.5) * 1e4).toFixed(2)), `volume-weighted price against the median (${out.volumeWeightedVsMedianBps} bps)`);
  ok(out.matched === 5 && out.complete === true && !Object.values(by).some((v) => "price" in v || "last" in v), "per-venue rows carry deviations, not prices");
  noSourceFigure("exchange-spread", out);
  ok(/deviationBps: \(venue price - median venue price\)/.test(out.method), "the answer states its formulas");
  const usdt = await h("exchange-spread")({ coin: "ethereum", quote: "usdt", limit: 2 });
  ok(usdt.quote === "USDT" && usdt.venuesCompared === 3 && usdt.venues.length === 2 && usdt.truncated === true && usdt.venues.some((v) => v.venue === "Venue E" && near(v.deviationBps, +((19 / 1001) * 1e4).toFixed(2))), "a quote filter compares only that quote (median 1001); a capped list says so");
  ok(calls.length === 1, "the filter was answered from the cached document");
  await throws(h("exchange-spread")({ coin: "solo" }), 422, "one live venue is nothing to compare", /Fewer than two/);
  await throws(h("exchange-spread")({}), 400, "coin is required");
  await throws(h("exchange-spread")({ coin: "ethereum", quote: "US D" }), 400, "a malformed quote");
  await throws(h("exchange-spread")({ coin: "../x" }), 400, "a path-shaped coin id never reaches the URL");
  await throws(h("exchange-spread")({ coin: "nope" }), 422, "an unknown coin (upstream 404)", /coin with the id "nope"/);
  // An unknown coin id is remembered for a short time: the same id again costs no upstream read.
  const before = calls.length;
  await throws(h("exchange-spread")({ coin: "nope" }), 422, "the same unknown coin again", /coin with the id "nope"/);
  await throws(h("exchange-spread")({ coin: " NOPE ", quote: "USDT" }), 422, "the same unknown coin in another case and with a quote", /coin with the id "nope"/);
  ok(calls.length === before, `an unknown coin sent again makes no upstream read (${calls.length - before} more)`);
  {
    const realNow = Date.now;
    Date.now = () => realNow() + UNKNOWN_ID_TTL_MS + 1000;
    await throws(h("exchange-spread")({ coin: "nope" }), 422, "the unknown coin after the memory's window");
    Date.now = realNow;
    ok(calls.length === before + 1 && UNKNOWN_ID_TTL_MS === 300_000, "an unknown coin is read again after five minutes");
  }
  // An upstream failure is not a verdict on the id: nothing is remembered.
  const saved = routes;
  routes = [[(u) => u.pathname === "/api/v3/coins/flaky-coin", () => jsonRes(500, {})]];
  await throws(h("exchange-spread")({ coin: "flaky-coin" }), 502, "an upstream failure on the tickers");
  const afterFail = calls.length;
  await throws(h("exchange-spread")({ coin: "flaky-coin" }), 502, "the same coin after a failed read");
  ok(calls.length > afterFail, "a coin whose read failed upstream is read again");
  // The remembered set is bounded.
  reset(); routes = [];
  for (let k = 0; k < UNKNOWN_ID_MAX + 3; k++) await h("exchange-spread")({ coin: `ghost-${k}` }).catch(() => {});
  calls.length = 0;
  await h("exchange-spread")({ coin: "ghost-0" }).catch(() => {});
  await h("exchange-spread")({ coin: `ghost-${UNKNOWN_ID_MAX + 2}` }).catch(() => {});
  ok(calls.length === 1, `the remembered coins hold ${UNKNOWN_ID_MAX} ids, oldest dropped first`);
  routes = saved; reset();
}

// ----------------------------------------------------------------------------
// defi-screener and chain-board
// ----------------------------------------------------------------------------
const mk = (id, symbol, cap, vol, ch24, ch7, ath, fdv, rank) => ({ id, symbol, name: id, market_cap: cap, total_volume: vol, price_change_percentage_24h: ch24, price_change_percentage_7d_in_currency: ch7, ath_change_percentage: ath, fully_diluted_valuation: fdv, market_cap_rank: rank });
const DEFI = [
  mk("big", "big", 600, 30, 1, 5, -40, 600, 10),
  mk("churn", "chn", 200, 100, -2, -8, -85, 500, 30),   // turnover 50%, drawdown 85%, fdv 2.5x
  mk("mid", "mid", 150, 3, 4, 2, -10, 150, 40),
  mk("tiny", "tny", 50, 1, null, null, null, null, null),
  mk("zero", "zro", 0, 1, 1, 1, -1, 1, null),           // no market cap: left out
];
const MARKETS = [mk("bitcoin", "btc", 5000, 100, -1, 0, -50, 5000, 1), mk("ethereum", "eth", 1000, 50, 2, 0, -60, 1000, 2), mk("solana", "sol", 200, 40, 5, 0, -70, 220, 6)];
const PLATFORMS = [
  { id: "ethereum", name: "Ethereum", chain_identifier: 1, native_coin_id: "ethereum" },
  { id: "base", name: "Base", chain_identifier: 8453, native_coin_id: "ethereum" },
  { id: "arbitrum-one", name: "Arbitrum One", chain_identifier: 42161, native_coin_id: "ethereum" },
  { id: "solana", name: "Solana", chain_identifier: null, native_coin_id: "solana" },
  { id: "ordinals", name: "Bitcoin", chain_identifier: null, native_coin_id: "bitcoin" },
  { id: "obscure", name: "Obscure", chain_identifier: 7, native_coin_id: "obscure-coin" },
  { id: "nameless", name: "Nameless", chain_identifier: 9, native_coin_id: "" },
];
routes = [
  [(u) => u.pathname === "/api/v3/coins/markets" && u.searchParams.get("category") === "decentralized-finance-defi", () => jsonRes(200, DEFI)],
  [(u) => u.pathname === "/api/v3/coins/markets" && !u.searchParams.get("category"), () => jsonRes(200, MARKETS)],
  [path("/asset_platforms"), () => jsonRes(200, PLATFORMS)],
  [path("/global"), () => jsonRes(200, { data: { total_market_cap: { usd: 10000 }, market_cap_change_percentage_24h_usd: 0.5 } })],
];
reset();
{
  const out = await h("defi-screener")({});
  ok(out.screened === 4 && out.matched === 4 && out.sort === "market_cap" && out.tokens[0].id === "big" && out.tokens[0].capRank === 1, "four tokens with a market cap, by cap");
  ok(!("marketCapUsd" in out.categoryTotals) && near(out.categoryTotals.turnoverPct, 13.4) && near(out.categoryTotals.top10CapSharePct, 100), "category totals: turnover and top-ten share, never the summed cap");
  ok(near(out.categoryTotals.capWeightedChange7dPct, +(1700 / 950).toFixed(2)), "cap-weighted 7-day move");
  noSourceFigure("defi-screener", out);
  ok(/change24hPercentile/.test(out.method), "the answer states its formulas");
  // cap-weighted 24h change over the three that report one: (600*1 + 200*-2 + 150*4) / 950
  ok(near(out.categoryTotals.capWeightedChange24hPct, +(800 / 950).toFixed(2)) && near(out.categoryTotals.tokensUpSharePct, 66.67), "cap-weighted move and the share of tokens up, over tokens that report a move");
  const by = Object.fromEntries(out.tokens.map((t) => [t.id, t]));
  ok(near(by.churn.capSharePct, 20) && near(by.churn.turnoverPct, 50) && near(by.churn.fdvToCapRatio, 2.5) && near(by.churn.change24hVsCategoryPct, +(-2 - 800 / 950).toFixed(2)), "computed columns: cap share, turnover, dilution, move against the category");
  ok(by.churn.flags.join() === "high-turnover,deep-drawdown,dilution-overhang" && by.big.flags.length === 0, "flags at their thresholds");
  ok(by.churn.change24hPercentile === 33.3 && by.mid.change24hPercentile === 100 && near(by.churn.change7dVsCategoryPct, +(-8 - 1700 / 950).toFixed(2)) && by.churn.athDrawdownBand === "more than 80% below" && by.big.athDrawdownBand === "20-50% below", "percentiles, the 7-day move against the category and the drawdown band");
  ok(["change24hPct", "change7dPct", "athDrawdownPct"].every((k) => !(k in by.big)), "the source's own percent changes are not answered");
  ok(by.tiny.change24hPercentile === null && by.tiny.change24hVsCategoryPct === null && by.tiny.athDrawdownBand === null && by.tiny.fdvToCapRatio === null, "a missing input reads null, never zero");
  ok(!("marketCap" in by.big) && !("price" in by.big) && !("volume" in by.big), "token rows carry shares and ratios, not the upstream's cap, price or volume");
  const turn = await h("defi-screener")({ sort: "turnover", minMarketCapUsd: 100, limit: 2 });
  ok(turn.tokens.map((t) => t.id).join() === "churn,big" && turn.matched === 3 && turn.truncated === true && turn.tokens[0].rank === 1 && turn.tokens[0].capRank === 2, "sort by turnover over a cap floor: rank in this order, capRank in the category");
  const dd = await h("defi-screener")({ sort: "ath_drawdown", minTurnoverPct: 2 });
  ok(dd.tokens.map((t) => t.id).join() === "churn,big,mid,tiny", "deepest drawdown first, unknown last");
  ok(calls.length === 1, "three screens, one upstream read");
  await throws(h("defi-screener")({ sort: "tvl" }), 400, "an unknown sort names the choices", /market_cap, turnover/);
  await throws(h("defi-screener")({ limit: 0 }), 400, "limit 0");
  await throws(h("defi-screener")({ minMarketCapUsd: -1 }), 400, "a negative floor");

  const board = await h("chain-board")({});
  ok(calls.length === 4, `chain-board reads three documents (${calls.length - 1})`);
  ok(board.chainsTracked === 6 && board.chainsRanked === 5 && board.chainsOutsideTop250 === 1 && board.matched === 3, "chains with a native coin, those ranked, and those outside the 250 largest");
  ok(board.assets.map((a) => a.nativeCoin).join() === "bitcoin,ethereum,solana" && board.assets[1].symbol === "ETH", "one row per native asset, by market cap");
  const eth = board.assets[1];
  ok(eth.chainCount === 3 && eth.chains[0].id === "ethereum" && eth.chains.map((c) => c.chainId).join() === "1,42161,8453", "the asset's own chain first, then by name");
  ok(near(eth.capSharePct, 10) && near(eth.change24hVsMarketPct, 1.5) && near(eth.turnoverPct, 5) && eth.capRank === 2 && eth.athDrawdownBand === "50-80% below" && eth.change24hPercentile === 66.7, "share of the whole market, move against it and its percentile, turnover, the drawdown band");
  ok(!("change24hPct" in eth) && !("athDrawdownPct" in eth), "the source's own percent changes are not answered");
  ok(near(board.market.nativeAssetsCapSharePct, 62) && !("change24hPct" in board.market) && near(board.market.outpacingMarketSharePct, 66.67), "the ranked native assets' share of the market and the share beating it");
  noSourceFigure("chain-board", board);
  const byChains = await h("chain-board")({ sort: "chains", limit: 1 });
  ok(byChains.assets[0].nativeCoin === "ethereum" && byChains.truncated === true && byChains.returned === 1, "sort by chain count; a capped list says so");
  ok(calls.length === 4, "the second board came from the cache");
  await throws(h("chain-board")({ sort: "tvl" }), 400, "an unknown sort");
}

// ----------------------------------------------------------------------------
// dex-volume-board
// ----------------------------------------------------------------------------
const poolRow = (dex, address, name, vol, liq, buys, sells) => ({ id: `net_${address}`, type: "pool", attributes: { address, name, volume_usd: { h24: String(vol) }, reserve_in_usd: String(liq), transactions: { h24: { buys, sells } } }, relationships: { dex: { data: { id: dex, type: "dex" } } } });
const PAGE1 = { data: [poolRow("alpha", "0xa1", "A / B", 600, 200, 30, 10), poolRow("alpha", "0xa2", "A / C", 200, 100, 5, 5), poolRow("beta", "0xb1", "B / C", 150, 300, 10, 30)], included: [{ id: "alpha", type: "dex", attributes: { name: "Alpha DEX" } }, { id: "beta", type: "dex", attributes: { name: "Beta DEX" } }] };
const PAGE2 = { data: [poolRow("gamma", "0xc1", "C / D", 50, 400, 1, 1), poolRow("alpha", "0xa1", "A / B", 600, 200, 30, 10)], included: [{ id: "gamma", type: "dex", attributes: { name: "Gamma DEX" } }] }; // 0xa1 moved pages mid-read
routes = [[(u) => u.pathname === "/api/v3/onchain/networks/base/pools", (u) => jsonRes(200, u.searchParams.get("page") === "1" ? PAGE1 : u.searchParams.get("page") === "2" ? PAGE2 : { data: [] })]];
reset();
{
  // The board reads the first pool page and no page past it (the source
  // serves its pool lists' first page alone on the lower plans).
  ok(DEX_BOARD_PAGES === 1 && DEX_BOARD_POOLS === 20 && readsPerDay("dex-volume-board") === 48, "the board is one page of 20 pools, one document per cache window");
  const out = await h("dex-volume-board")({ network: "Base" });
  ok(calls.length === 1 && calls[0].url.searchParams.get("page") === "1" && calls[0].url.searchParams.get("sort") === "h24_volume_usd_desc" && calls[0].url.searchParams.get("include") === "dex", `the board is one page read: page 1, by 24h volume, with DEX names (${calls.length})`);
  ok(out.network === "base" && out.poolsRead === 3 && /3 largest pools/.test(out.scope) && !("poolsRequested" in out) && !("note" in out), "the scope states the pools read; no note when nothing more was asked for");
  ok(!("volume24hUsd" in out.totals) && !("liquidityUsd" in out.totals) && near(out.totals.turnover, 1.58) && out.totals.dexes === 2, "totals over the pools read: turnover and the DEX count, never a summed volume or liquidity");
  noSourceFigure("dex-volume-board", out);
  ok(near(out.totals.topDexSharePct, 84.21) && out.totals.hhi === Math.round((800 / 950 * 100) ** 2 + (150 / 950 * 100) ** 2) && out.flags.join() === "concentrated", "top share, concentration index and the flag above half");
  const a = out.dexes[0];
  ok(a.dex === "alpha" && a.name === "Alpha DEX" && a.rank === 1 && near(a.volumeSharePct, 84.21) && near(a.liquiditySharePct, 50) && near(a.turnover, 2.67) && a.pools === 2, "a DEX row: volume share, liquidity share, turnover, pool count");
  ok(near(a.buyTradeSharePct, 70) && a.topPool.address === "0xa1" && near(a.topPool.shareOfDexVolumePct, 75), "buy share of trades and the DEX's largest pool");
  ok(out.matched === 2 && out.complete === true, "list fields");
  const one = await h("dex-volume-board")({ network: "base", pools: 20, limit: 1 });
  ok(one.dexes.length === 1 && one.truncated === true && calls.length === 1, "a capped list says so, from the cache");
  // A former size (40 to 100) is still answered: over the 20 the board reads, and the answer says so.
  for (const pools of [40, 60, 80, 100]) {
    const more = await h("dex-volume-board")({ network: "base", pools });
    ok(more.poolsRead === 3 && more.poolsRequested === pools && /20 largest pools by 24h volume and no more/.test(more.note) && JSON.stringify(more.dexes) === JSON.stringify(out.dexes), `pools=${pools} is answered over the pools the board reads, with poolsRequested and a note`);
  }
  ok(calls.length === 1 && calls.every((c) => c.url.searchParams.get("page") === "1"), `no size asks the source for a page past the first (${calls.map((c) => c.url.searchParams.get("page")).join()})`);
  await throws(h("dex-volume-board")({ network: "base", pools: 30 }), 400, "pools is 20 (or a former size)", /"pools" is 20/);
  await throws(h("dex-volume-board")({ network: "base", pools: 120 }), 400, "pools above 100");
  await throws(h("dex-volume-board")({}), 400, "network is required");
  await throws(h("dex-volume-board")({ network: "a/b" }), 400, "a path-shaped network never reaches the URL");
  routes = [[(u) => u.pathname.startsWith("/api/v3/onchain/networks/empty/"), () => jsonRes(200, { data: [] })]];
  await throws(h("dex-volume-board")({ network: "empty", pools: 20 }), 422, "a network with no pools", /network id/);
  // The first page is read alone: an unknown network costs one upstream read, whatever `pools` asks for,
  // and is remembered for a short time, so the same id sent again costs none.
  reset();
  routes = [[(u) => u.pathname === "/api/v3/onchain/networks/base/pools", (u) => jsonRes(200, u.searchParams.get("page") === "1" ? PAGE1 : PAGE2)]];
  await throws(h("dex-volume-board")({ network: "nope-net", pools: 100 }), 422, "an unknown network", /network "nope-net"/);
  ok(calls.length === 1 && calls[0].url.searchParams.get("page") === "1", `an unknown network with pools=100 is one upstream read (${calls.length})`);
  await throws(h("dex-volume-board")({ network: "nope-net", pools: 100 }), 422, "the same unknown network again", /network "nope-net"/);
  await throws(h("dex-volume-board")({ network: "NOPE-NET", pools: 20 }), 422, "the same unknown network in another case", /network "nope-net"/);
  ok(calls.length === 1, `an unknown network sent again makes no upstream read (${calls.length - 1} more)`);
  const known = await h("dex-volume-board")({ network: "base", pools: 100 });
  ok(known.poolsRead === 3 && calls.length === 2 && calls[1].url.searchParams.get("page") === "1", `a known network with pools=100 is one page read, the first (${calls.length - 1})`);
  // An upstream failure is not a verdict on the network id: nothing is remembered.
  reset();
  routes = [[(u) => u.pathname.startsWith("/api/v3/onchain/networks/flaky/"), () => jsonRes(500, {})]];
  await throws(h("dex-volume-board")({ network: "flaky", pools: 100 }), 502, "an upstream failure on the first page");
  const afterFail = calls.length;
  routes = [[(u) => u.pathname.startsWith("/api/v3/onchain/networks/flaky/"), (u) => jsonRes(200, u.searchParams.get("page") === "1" ? PAGE1 : { data: [] })]];
  ok((await h("dex-volume-board")({ network: "flaky", pools: 20 })).poolsRead === 3 && calls.length === afterFail + 1, "a network whose read failed upstream is read again");
  // The remembered set is bounded.
  reset();
  routes = [];
  for (let k = 0; k < UNKNOWN_ID_MAX + 3; k++) await h("dex-volume-board")({ network: `ghost-${k}`, pools: 20 }).catch(() => {});
  calls.length = 0;
  await h("dex-volume-board")({ network: "ghost-0", pools: 20 }).catch(() => {});
  await h("dex-volume-board")({ network: `ghost-${UNKNOWN_ID_MAX + 2}`, pools: 20 }).catch(() => {});
  ok(calls.length === 1, `the remembered set holds ${UNKNOWN_ID_MAX} ids, oldest dropped first`);
  reset();
}

// ----------------------------------------------------------------------------
// dex-pool-health
// ----------------------------------------------------------------------------
const NOW = Date.now();
const POOL = (over = {}) => ({ data: { id: "eth_0xpool", type: "pool", attributes: { address: "0xpool00000000000000000000000000000000000001", name: "WETH / USDC 0.05%", pool_created_at: new Date(NOW - 400 * 86_400_000).toISOString(), reserve_in_usd: "2000000", volume_usd: { h24: "3000000" }, transactions: { h24: { buys: 60, sells: 40, buyers: 30, sellers: 20 } }, locked_liquidity_percentage: "12.5", ...over }, relationships: { dex: { data: { id: "uniswap_v3", type: "dex" } } } } });
const trade = (usd, kind, wallet, minsAgo, extra = {}) => ({ id: `t${usd}${wallet}${minsAgo}`, type: "trade", attributes: { volume_in_usd: String(usd), kind, tx_from_address: wallet, block_timestamp: new Date(NOW - minsAgo * 60_000).toISOString(), is_anomalous: false, ...extra } });
// 40 trades: wallet w0 makes 16 (40%), w1 makes 4, twenty others one each.
const TRADES = { data: [
  ...Array.from({ length: 16 }, (_, k) => trade(100, k % 2 ? "sell" : "buy", "w0", k)),
  ...Array.from({ length: 4 }, (_, k) => trade(1000, "buy", "w1", 20 + k)),
  ...Array.from({ length: 19 }, (_, k) => trade(200, "sell", `x${k}`, 30 + k)),
  trade(50000, "buy", "x99", 60, { is_anomalous: true }),
] };
const PA = "0xPOOL00000000000000000000000000000000000001";
const poolPath = "/api/v3/onchain/networks/eth/pools/0xpool00000000000000000000000000000000000001";
let poolDoc = POOL(), tradesDoc = TRADES;
routes = [[(u) => u.pathname === poolPath, () => jsonRes(200, poolDoc)], [(u) => u.pathname === `${poolPath}/trades`, () => jsonRes(200, tradesDoc)]];
reset();
{
  const out = await h("dex-pool-health")({ network: "eth", pool: PA });
  ok(calls.length === 2, "two reads: the pool and its latest trades (a hex address is lowercased for the path)");
  ok(out.pool === "0xpool00000000000000000000000000000000000001" && out.name === "WETH / USDC 0.05%" && out.dex === "uniswap_v3" && out.ageDays === 400, "identity and age");
  ok(out.liquidityTier === "moderate" && out.turnover24h === 1.5, "liquidity tier and turnover");
  ok(["liquidityUsd", "volume24hUsd", "lockedLiquidityPct"].every((k) => !(k in out)), "the pool's own liquidity, volume and locked share are not answered");
  ok(out.activity24h.tier === "moderate" && !("trades" in out.activity24h) && out.activity24h.buyTradeSharePct === 60 && out.activity24h.buyerSharePct === 60 && out.activity24h.buySellRatio === 1.5, "24h activity: a tier, buy share of trades and of traders, buy/sell ratio");
  ok(out.activity24h.tradesPerTrader === null && !("uniqueTraders" in out.activity24h) && !("unique_traders" in out.activity24h), "CONTROL: a pool document with no trader count answers tradesPerTrader null");
  // liquidity (log10(2e6) - 4) / 3 = 0.767; activity log10(101) / 3 = 0.668; flow 1 - 10/50; wallets 1 - 40/50; age 400 days
  const hs = out.healthScore;
  ok(JSON.stringify(hs.components) === JSON.stringify({ depth: 77, activity: 67, balance: 80, wallets: 20, age: 100 }), `health score components from the stated formulas (${JSON.stringify(hs.components)})`);
  ok(hs.score === Math.round((35 * 77 + 20 * 67 + 15 * 80 + 15 * 20 + 15 * 100) / 100) , `the score is the weighted mean (${hs.score})`);
  const r = out.recentTrades;
  ok(r.count === 40 && r.uniqueWallets === 22 && near(r.topWalletTradeSharePct, 40) && near(r.repeatWalletTradeSharePct, 50) && r.anomalous === 1, "wallet mix of the latest trades: top wallet, repeat wallets, anomalous count");
  ok(r.largestToMedian === 250 && r.p90ToMedian === 5 && near(r.largestShareOfLiquidityPct, 2.5) && r.windowMinutes === 60 && !("medianUsd" in r) && !("largestUsd" in r), "trade sizes against the median, and the window they span");
  noSourceFigure("dex-pool-health", out);
  ok(/healthScore\.score is the weighted mean/.test(out.method), "the answer states its formulas");
  // buy volume: 8*100 + 4*1000 + 50000 of 16*100 + 4000 + 19*200 + 50000
  ok(near(r.buyVolumeSharePct, +((54800 / 59400) * 100).toFixed(2)), "buy share of recent volume");
  ok(near(out.priceImpactEstimate.per10kUsdPct, +((10000 / 1010000) * 100).toFixed(4)) && near(out.priceImpactEstimate.per1kUsdPct, +((1000 / 1001000) * 100).toFixed(4)) && /constant product/.test(out.priceImpactEstimate.method), "price-impact estimate and its method");
  ok(out.flags.join() === "wallet-concentration", `one wallet above a quarter of the latest trades is flagged (${out.flags.join()})`);
  ok(!JSON.stringify(out).includes("tx_from_address") && !JSON.stringify(out).includes("w0"), "no trade row or wallet address is passed through");
  const again = await h("dex-pool-health")({ network: "eth", pool: PA.toLowerCase() });
  ok(again.cached === true && calls.length === 2, "a repeat call is served from the cache");

  reset();
  poolDoc = POOL({ reserve_in_usd: "20000", volume_usd: { h24: "200000" }, pool_created_at: new Date(NOW - 2 * 86_400_000).toISOString(), transactions: { h24: { buys: 95, sells: 5, buyers: 3, sellers: 1 } } });
  tradesDoc = { data: Array.from({ length: 30 }, (_, k) => trade(10, "buy", `r${k % 3}`, k)) };
  const thin = await h("dex-pool-health")({ network: "eth", pool: PA });
  ok(thin.flags.join() === "thin-liquidity,new-pool,high-churn,one-sided-flow,wallet-concentration,repeat-wallet-flow", `each threshold sets its flag (${thin.flags.join()})`);
  reset();
  // The source's per-day distinct trader count (unique_traders) is answered
  // only as the day's trades per trader, never as the count itself.
  poolDoc = POOL({ transactions: { h24: { buys: 60, sells: 40, buyers: 30, sellers: 20, unique_traders: 8 } } }); tradesDoc = TRADES;
  const churn = await h("dex-pool-health")({ network: "eth", pool: PA });
  ok(churn.activity24h.tradesPerTrader === 12.5 && !JSON.stringify(churn).includes("unique_traders") && !("uniqueTraders" in churn.activity24h), `tradesPerTrader is the day's trades over its distinct traders (${churn.activity24h.tradesPerTrader})`);
  noSourceFigure("dex-pool-health with a trader count", churn);
  poolDoc = POOL({ transactions: { h24: { buys: 60, sells: 40, unique_traders: 0 } } });
  reset();
  ok((await h("dex-pool-health")({ network: "eth", pool: PA })).activity24h.tradesPerTrader === null, "a zero trader count answers null, never a division by zero");
  reset();
  poolDoc = POOL({ transactions: { h24: { buys: 0, sells: 0 } } }); tradesDoc = { data: [] };
  const idle = await h("dex-pool-health")({ network: "eth", pool: PA });
  ok(idle.recentTrades === null && idle.flags.join() === "no-recent-trades" && idle.activity24h.buyTradeSharePct === null, "an idle pool: no trade block, the flag, a null share");
  await throws(h("dex-pool-health")({ network: "eth" }), 400, "pool is required");
  await throws(h("dex-pool-health")({ network: "eth", pool: "0x12/../x" }), 400, "a path-shaped pool never reaches the URL");
  for (const pool of [`0x${"a".repeat(30)}/../trades`, `0x${"a".repeat(30)}.json`, `${"A".repeat(25)} B`, `0x${"a".repeat(30)}%2f`]) {
    const before = calls.length;
    await throws(h("dex-pool-health")({ network: "eth", pool }), 400, `a pool of the right length with a separator (${pool.slice(-8)}) is refused`);
    ok(calls.length === before, "and makes no upstream read");
  }
  await throws(h("dex-pool-health")({ pool: PA }), 400, "network is required");
  // The pool is read first and alone: an unknown pool is one upstream read, and is remembered.
  reset();
  const GHOST = "0x00000000000000000000000000000000000000ff";
  await throws(h("dex-pool-health")({ network: "eth", pool: GHOST }), 422, "an unknown pool (upstream 404)", /No pool "0x0{38}ff" is tracked on network "eth"/);
  ok(calls.length === 1 && !calls[0].url.pathname.endsWith("/trades"), `an unknown pool is one upstream read, the pool itself (${calls.length})`);
  await throws(h("dex-pool-health")({ network: "eth", pool: GHOST }), 422, "the same unknown pool again", /No pool/);
  await throws(h("dex-pool-health")({ network: "ETH", pool: GHOST.toUpperCase().replace("0X", "0x") }), 422, "the same unknown pool in another case", /No pool/);
  ok(calls.length === 1, `an unknown pool sent again makes no upstream read (${calls.length - 1} more)`);
  await throws(h("dex-pool-health")({ network: "base", pool: GHOST }), 422, "the same address on another network");
  ok(calls.length === 2, "the memory is per network and pool");
  poolDoc = POOL(); tradesDoc = TRADES;
  ok((await h("dex-pool-health")({ network: "eth", pool: PA })).name === "WETH / USDC 0.05%" && calls.length === 4, "a known pool is still read: the pool, then its trades");
  // An upstream failure is not a verdict on the pool: nothing is remembered.
  reset();
  const keep = routes;
  routes = [[(u) => u.pathname === poolPath, () => jsonRes(500, {})]];
  await throws(h("dex-pool-health")({ network: "eth", pool: PA }), 502, "an upstream failure on the pool");
  routes = keep;
  ok((await h("dex-pool-health")({ network: "eth", pool: PA })).liquidityTier === "moderate", "a pool whose read failed upstream is read again");
  // The pool's totals are kept longer than its trades: past the trades' window only the trades are read again.
  reset();
  await h("dex-pool-health")({ network: "eth", pool: PA });
  {
    const realNow = Date.now;
    Date.now = () => realNow() + SCREEN_TTL.poolTrades + 1000;
    const later = await h("dex-pool-health")({ network: "eth", pool: PA });
    Date.now = realNow;
    ok(calls.length === 3 && calls[2].url.pathname.endsWith("/trades") && later.cached === false, `past the trades' window one read, the trades (${calls.length - 2})`);
  }
  // The remembered set is bounded.
  reset(); routes = [];
  const ghost = (k) => `0x${String(k).padStart(40, "0")}`;
  for (let k = 0; k < UNKNOWN_ID_MAX + 3; k++) await h("dex-pool-health")({ network: "eth", pool: ghost(k) }).catch(() => {});
  calls.length = 0;
  await h("dex-pool-health")({ network: "eth", pool: ghost(0) }).catch(() => {});
  await h("dex-pool-health")({ network: "eth", pool: ghost(UNKNOWN_ID_MAX + 2) }).catch(() => {});
  ok(calls.length === 1, `the remembered pools hold ${UNKNOWN_ID_MAX} ids, oldest dropped first`);
  routes = keep; reset();
}

// ----------------------------------------------------------------------------
// The trades read answering "not found" after the pool read succeeded says
// nothing about the pool: it is answered from the pool's own data with the
// trades absent (and a field saying so), and the pool is never remembered as
// unknown.
// ----------------------------------------------------------------------------
{
  reset();
  const keep = routes;
  let tradesStatus = 404;
  routes = [[(u) => u.pathname === poolPath, () => jsonRes(200, POOL())], [(u) => u.pathname === `${poolPath}/trades`, () => (tradesStatus === 200 ? jsonRes(200, TRADES) : jsonRes(tradesStatus, {}))]];
  const first = await h("dex-pool-health")({ network: "eth", pool: PA }).catch((e) => e);
  ok(!(first instanceof Error) && first.name === "WETH / USDC 0.05%" && first.liquidityTier === "moderate" && first.activity24h.tier === "moderate", `a trades 404 after a good pool read is answered from the pool's data (${first instanceof Error ? `${first.statusCode} ${first.message}` : "200"})`);
  ok(first.recentTrades === null && first.tradesRead === false && !first.flags.includes("wallet-concentration"), "the trades are absent and a field says they were not read");
  const second = await h("dex-pool-health")({ network: "eth", pool: PA }).catch((e) => e);
  ok(!(second instanceof Error) && calls.length === 3 && calls[2].url.pathname.endsWith("/trades"), `the pool is not remembered as unknown: the next call reads the trades again (${calls.length} reads${second instanceof Error ? `, ${second.statusCode}` : ""})`);
  tradesStatus = 200;
  const third = await h("dex-pool-health")({ network: "eth", pool: PA });
  ok(third.recentTrades?.count === 40 && third.tradesRead === true && third.flags.join() === "wallet-concentration", "once the trades answer, the full answer is computed (no kept trades-absent answer)");
  reset();
  tradesStatus = 500;
  await throws(h("dex-pool-health")({ network: "eth", pool: PA }), 502, "a failed trades read is an upstream failure");
  tradesStatus = 200;
  ok((await h("dex-pool-health")({ network: "eth", pool: PA })).recentTrades?.count === 40, "and nothing is remembered from it");
  ok(CRYPTO_SCREENS_TOOLS.find((t) => t.slug === "dex-pool-health").discovery.output.example.tradesRead === true, "the published example carries the field");
  routes = keep; reset();
}

// ----------------------------------------------------------------------------
// An upstream 200 whose body is JSON but not a document (null, a string, a
// number) is an upstream failure: 502 with the usual wording, never a 500, and
// nothing of it is kept.
// ----------------------------------------------------------------------------
{
  const keep = routes;
  const inputs = { "funding-screener": {}, "stablecoin-depeg-watch": {}, "exchange-spread": { coin: "ethereum" }, "defi-screener": {}, "chain-board": {}, "dex-volume-board": { network: "base" }, "dex-pool-health": { network: "eth", pool: PA } };
  for (const [label, text] of [["null", "null"], ["a string", '"busy"'], ["a number", "7"]]) {
    routes = [[() => true, () => jsonRes(200, text)]];
    for (const [slug, input] of Object.entries(inputs)) {
      reset();
      await throws(h(slug)(input), 502, `${slug}: a 200 whose body is ${label}`, /^Market data upstream returned (an unexpected shape|non-JSON)$/);
    }
  }
  // One of several documents unusable (chain-board's market totals; the pool's trades).
  reset();
  routes = [[path("/global"), () => jsonRes(200, "null")], [path("/coins/markets"), () => jsonRes(200, MARKETS)], [path("/asset_platforms"), () => jsonRes(200, PLATFORMS)]];
  await throws(h("chain-board")({}), 502, "chain-board: the market totals alone are null", /unexpected shape/);
  reset();
  routes = [[(u) => u.pathname === poolPath, () => jsonRes(200, POOL())], [(u) => u.pathname === `${poolPath}/trades`, () => jsonRes(200, "null")]];
  await throws(h("dex-pool-health")({ network: "eth", pool: PA }), 502, "dex-pool-health: the trades alone are null", /unexpected shape/);
  routes = [[(u) => u.pathname === poolPath, () => jsonRes(200, POOL())], [(u) => u.pathname === `${poolPath}/trades`, () => jsonRes(200, TRADES)]];
  ok((await h("dex-pool-health")({ network: "eth", pool: PA })).recentTrades?.count === 40, "an unusable body is not kept: the next read answers");
  routes = keep; reset();
}

// ----------------------------------------------------------------------------
// A deployment without a key: the pool endpoints answer 401, which is a 503
// (nothing charged) that relays nothing of the upstream body.
// ----------------------------------------------------------------------------
reset();
routes = [[(u) => u.pathname.startsWith("/api/v3/onchain/"), () => jsonRes(401, { status: { error_code: 401, error_message: "SECRET-UPSTREAM-TEXT sign up at a pricing page" } })]];
await throws(h("dex-pool-health")({ network: "eth", pool: PA }), 503, "keyless pool read", /^((?!SECRET).)*not configured((?!SECRET).)*$/);
await throws(h("dex-volume-board")({ network: "base", pools: 20 }), 503, "keyless board read", /^((?!SECRET).)*not configured((?!SECRET).)*$/);
ok(calls.every((c) => Object.keys(c.headers).every((k) => !/^x-cg-/i.test(k))), "no key header is sent when no key is set");

// With a key and the pro tier, the same reads carry the key header on the pro host.
{
  reset();
  process.env.COINGECKO_API_KEY = "placeholder-not-a-key"; process.env.COINGECKO_API_TIER = "pro";
  routes = [[(u) => u.pathname === poolPath, () => jsonRes(200, POOL())], [(u) => u.pathname === `${poolPath}/trades`, () => jsonRes(200, TRADES)]];
  const out = await h("dex-pool-health")({ network: "eth", pool: PA });
  ok(out.liquidityTier === "moderate" && calls.length === 2 && calls.every((c) => c.url.hostname === "pro-api.coingecko.com" && c.headers["x-cg-pro-api-key"] === "placeholder-not-a-key"), "keyed: the pro host with the key in its header");
  ok(!JSON.stringify(out).includes("placeholder-not-a-key") && calls.every((c) => !c.url.href.includes("placeholder-not-a-key")), "the key is in no URL and no answer");
  delete process.env.COINGECKO_API_KEY; delete process.env.COINGECKO_API_TIER;
}

// ----------------------------------------------------------------------------
// A whole day: one caller per tool polling every minute, each with the input
// that reads the most (pools=100). The upstream reads counted here are the
// daily budget those seven callers spend.
// ----------------------------------------------------------------------------
{
  reset(); __hlShared.clear(); // the venue hours are read with the first page, as on a fresh server
  poolDoc = POOL(); tradesDoc = TRADES;
  routes = [
    [path("/derivatives"), (u) => pagedRes(fullPage(Number(u.searchParams.get("page") || 1)), { next: true })], // every page full and above the floor: the cap is reached
    [(u) => u.pathname === "/api/v3/coins/markets" && u.searchParams.get("category") === "stablecoins", () => jsonRes(200, STABLES)],
    [coinTickers("ethereum"), () => jsonRes(200, TICKERS)],
    [(u) => u.pathname === "/api/v3/coins/markets" && u.searchParams.get("category") === "decentralized-finance-defi", () => jsonRes(200, DEFI)],
    [path("/coins/markets"), () => jsonRes(200, MARKETS)],
    [path("/asset_platforms"), () => jsonRes(200, PLATFORMS)],
    [path("/global"), () => jsonRes(200, { data: { total_market_cap: { usd: 10000 }, market_cap_change_percentage_24h_usd: 1 } })],
    [(u) => u.pathname === "/api/v3/onchain/networks/base/pools", (u) => jsonRes(200, u.searchParams.get("page") === "1" ? PAGE1 : PAGE2)],
    [(u) => u.pathname === poolPath, () => jsonRes(200, poolDoc)], [(u) => u.pathname === `${poolPath}/trades`, () => jsonRes(200, tradesDoc)],
  ];
  const polls = { "funding-screener": {}, "stablecoin-depeg-watch": {}, "exchange-spread": { coin: "ethereum" }, "defi-screener": {}, "chain-board": {}, "dex-volume-board": { network: "base", pools: 100 }, "dex-pool-health": { network: "eth", pool: PA } };
  const spent = {};
  const realNow = Date.now, t0 = realNow();
  for (let minute = 0; minute < 1440; minute++) {
    Date.now = () => t0 + minute * 60_000;
    for (const [slug, input] of Object.entries(polls)) { const before = calls.length; await h(slug)(input); spent[slug] = (spent[slug] || 0) + calls.length - before; }
  }
  Date.now = realNow;
  const want = Object.fromEntries(SLUGS.map((s) => [s, readsPerDay(s)]));
  ok(JSON.stringify(spent) === JSON.stringify(want), `a day of one-minute polls spends each tool's stated reads (${JSON.stringify(spent)})`);
  ok(calls.length === 2068, `a day of one-minute polls of all seven tools, one fixed input each, is ${calls.length} upstream reads (not a ceiling: inputs that change each call miss the cache; the screens' share of the day bounds those, test-coingecko-rate.js)`);
  ok(__test.memoCounts.computed === 864 && __test.memoCounts.kept === 1440 * 7 - 864, `and an answer was worked out only when one of its documents was read again (${__test.memoCounts.computed} of ${1440 * 7} calls)`);
  reset();
}

// ----------------------------------------------------------------------------
// The shared budget: with the minute spent, an uncached read is refused 503
// before any upstream call; an answer already cached still serves.
// ----------------------------------------------------------------------------
{
  reset();
  routes = [[path("/derivatives"), () => jsonRes(200, DERIVATIVES)], [coinTickers("ethereum"), () => jsonRes(200, TICKERS)]];
  process.env.COINGECKO_MAX_PER_MIN = "1";
  resetCgRateLimit();
  const first = await raw("funding-screener")({ coin: "ETH" });
  ok(first.venues === 4 && calls.length === 1, "the one token of the minute buys the first read");
  let refused = null;
  try { await raw("exchange-spread")({ coin: "ethereum" }); } catch (e) { refused = e; }
  ok(refused?.statusCode === 503 && calls.length === 1, `a second uncached read is a 503 with no upstream call (${refused?.statusCode}, ${calls.length} call)`);
  const cachedAgain = await raw("funding-screener")({ coin: "BTC" });
  ok(cachedAgain.cached === true && cachedAgain.venues === 3 && calls.length === 1, "a different question over the cached document spends no token");
  delete process.env.COINGECKO_MAX_PER_MIN;
  resetCgRateLimit();
}

// A daily ceiling, with a key set, refuses the same way.
{
  reset();
  routes = [[path("/derivatives"), () => jsonRes(200, DERIVATIVES)]];
  process.env.COINGECKO_API_KEY = "placeholder-not-a-key"; process.env.COINGECKO_DAILY_MAX = "1";
  resetCgRateLimit();
  await raw("funding-screener")({ coin: "ETH" });
  clearCryptoMarketsCache();
  let refused = null;
  try { await raw("funding-screener")({ coin: "ETH" }); } catch (e) { refused = e; }
  ok(refused?.statusCode === 503 && calls.length === 1, "past the daily ceiling an uncached read is a 503 with no upstream call");
  delete process.env.COINGECKO_API_KEY; delete process.env.COINGECKO_DAILY_MAX;
  resetCgRateLimit();
}

// Upstream failure mapping rides the shared read: a malformed document is a 502.
{
  reset();
  routes = [[path("/derivatives"), () => jsonRes(200, { not: "a list" })]];
  await throws(h("funding-screener")({ coin: "ETH" }), 502, "a document of the wrong shape", /unexpected shape/);
  routes = [[path("/derivatives"), () => jsonRes(500, "SECRET-UPSTREAM-TEXT")]];
  await throws(h("funding-screener")({ coin: "ETH" }), 502, "upstream 500", /^((?!SECRET).)*$/);
  reset();
  routes = [[path("/derivatives"), () => jsonRes(200, DERIVATIVES)]];
  const out = await h("funding-screener")({ coin: "ETH" });
  ok(out.venues === 4 && out.cached === false, "a failed read was not cached: the next one goes upstream and answers");
}

ok(answered.size === SLUGS.length, `every tool answered at least once here (${answered.size}/${SLUGS.length})`);
ok(uncredited.length === 0, `every answer carried the source credit${uncredited.length ? ` (missing on ${[...new Set(uncredited)].join(", ")})` : ""}`);

// The /ref and /aws copies (src/referral-gate.js and src/aws-marketplace-gate.js,
// through refAnswerOf) serve the public answer as it is: no screen carries a
// source figure, so none declares a trim, and the resold answer equals the
// public one, credit included.
{
  const { refAnswerOf } = await import("../src/resale-terms.js");
  for (const t of CRYPTO_SCREENS_TOOLS) {
    const pub = structuredClone(t.discovery.output.example);
    const pubText = JSON.stringify(pub);
    const ref = refAnswerOf(t, pub);
    ok(typeof t.refAnswer !== "function" && JSON.stringify(ref) === pubText && ref.credit === creditOf(t.slug), `${t.slug}: the resold answer is the public one, with the credit`);
  }
}

console.log(`\ntest-crypto-screens-kit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
