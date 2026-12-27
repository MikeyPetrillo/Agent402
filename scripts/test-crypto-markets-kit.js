import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { readFileSync } from "node:fs";
// scripts/test-crypto-markets-kit.js
// Offline tests for src/tools/crypto-markets-kit.js. No network: globalThis.fetch
// is stubbed. Covers the catalog envelope (12 tools, prices, GET routes, no
// em dashes, source + fetchedAt on every example), the Demo key header (sent
// when COINGECKO_API_KEY is set, absent otherwise), the in-process cache (a
// repeat call inside the TTL makes no second fetch; a different input does),
// the upstream status mapping (404 -> 422, 429 -> 503 after one retry, 5xx ->
// 502, 401 -> 422, non-JSON -> 502, a deadline -> 503 naming the step, body never relayed),
// input validation (400), and fixture output shapes per tool. Live coverage
// is the examples themselves (every example answers live; see test-all).

import { CRYPTO_MARKETS_TOOLS, clearCryptoMarketsCache, __test , resetCgRateLimit, ECB_CHECK, ECB_READ_MS, ECB_READ_ATTEMPTS, COMPUTED_MARKET_SLUGS, COMPUTED_HISTORY_SLUGS, COIN_PROFILE_LEG, matchOf, profileMarket, rwaComputed } from "../src/tools/crypto-markets-kit.js";
import { COINGECKO_CREDIT } from "../src/data-attribution.js";
import { RAW_SOURCE_FIELDS, RESALE_BARRED, RESALE_COMPUTED, MARKET_DATA_CLEARANCE } from "../src/resale-terms.js";
import { resetPriceCheck } from "../src/tools/crypto-kit.js";
import { __hlShared } from "../src/tools/hyperliquid-shared.js";
// The source's own figures and series are never answered (src/resale-terms.js
// RAW_SOURCE_FIELDS): every key of an answer, at any depth, that is on the
// list. coin-price-by-contract keeps one: each token's price.
const rawKeysOf = (v, path = "", acc = []) => { if (Array.isArray(v)) v.forEach((x) => rawKeysOf(x, `${path}[]`, acc)); else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { const at = path ? `${path}.${k}` : k; if (RAW_SOURCE_FIELDS.includes(k)) acc.push(at); rawKeysOf(x, at, acc); } return acc; };
const rawOf = (slug, v) => rawKeysOf(v).filter((at) => !(slug === "coin-price-by-contract" && at === "tokens[].price"));
const rawAnswers = [];
import { RETIRED_TOOLS } from "../src/retired-tools.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
// The Demo-plan token bucket is a live guard (25/min); an offline suite makes
// dozens of stubbed calls, so refill before each one. The bucket itself is
// covered by its own case below.
// Every answer is read for the source credit (CoinGecko's terms: the
// sentence with its link, next to the data).
const answeredSlugs = new Set(), uncredited = [];
const h = (slug) => {
  const fn = CRYPTO_MARKETS_TOOLS.find((t) => t.slug === slug).handler;
  return (...args) => {
    resetCgRateLimit();
    return fn(...args).then((r) => { answeredSlugs.add(slug); if (r?.credit !== COINGECKO_CREDIT) uncredited.push(slug); for (const at of rawOf(slug, r)) rawAnswers.push(`${slug}: ${at}`); return r; });
  };
};

async function throws(promise, status, label, re) {
  try { await promise; fail++; console.error(`ASSERT FAIL - ${label} (did not throw)`); }
  catch (e) {
    if (e.statusCode === status && (!re || re.test(e.message))) { pass++; console.log(`ok - ${label} -> ${status}`); }
    else { fail++; console.error(`ASSERT FAIL - ${label}: expected ${status}${re ? ` /${re.source}/` : ""}, got ${e.statusCode} (${e.message})`); }
  }
}

// ----------------------------------------------------------------------------
// fetch stub: routes by URL path, records every call
// ----------------------------------------------------------------------------
const calls = [];
let routes = {};
const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: () => null },
  json: async () => { if (typeof body === "string") throw new Error("not json"); return body; },
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  calls.push({ url: u, headers: init?.headers || {}, signal: init?.signal });
  for (const [prefix, responder] of Object.entries(routes)) {
    if (u.pathname.startsWith(prefix)) return typeof responder === "function" ? responder(u) : responder;
  }
  return jsonRes(404, { error: "coin not found" });
};
const reset = () => { calls.length = 0; clearCryptoMarketsCache(); };

// ----------------------------------------------------------------------------
// Catalog envelope
// ----------------------------------------------------------------------------
const EXPECTED = {
  "coin-price-by-contract": "$0.005", "coin-profile": "$0.008", "coin-history": "$0.005", "coin-ohlc": "$0.003",
  "coin-market-chart-range": "$0.008", "coin-categories": "$0.005", "global-defi": "$0.005", "exchanges": "$0.003",
  "exchange-tickers": "$0.008", "exchange-rates": "$0.005", "coin-search": "$0.005",
  "rwa-markets": "$0.006", "rwa-asset": "$0.006", "rwa-perps": "$0.006", "rwa-issuer": "$0.006",
};
ok(CRYPTO_MARKETS_TOOLS.length === 15, `15 tools exported (rwa-list and rwa-issuers retired 2026-12-01, rwa-perps added 2026-12-05; got ${CRYPTO_MARKETS_TOOLS.length})`);
// The marks: one tool keeps a price and stays barred from resale; every other
// is computed here and cleared over market data, with an example that carries
// no source figure, a description that says so, and the source credit.
{
  const by = (slug) => CRYPTO_MARKETS_TOOLS.find((t) => t.slug === slug);
  const barred = CRYPTO_MARKETS_TOOLS.filter((t) => t.resale === RESALE_BARRED).map((t) => t.slug);
  ok(barred.join() === "coin-price-by-contract" && by("coin-price-by-contract").resaleCleared !== true, `only the tool that still answers a price is barred from resale, and it is never cleared (${barred.join()})`);
  const computed = [...COMPUTED_HISTORY_SLUGS, ...COMPUTED_MARKET_SLUGS];
  ok(computed.length === CRYPTO_MARKETS_TOOLS.length - 1 && computed.every((x) => by(x)?.resale === RESALE_COMPUTED && by(x).resaleCleared === true && by(x).resaleClearedBy === MARKET_DATA_CLEARANCE), "every other tool is marked computed and cleared over market data");
  for (const t of CRYPTO_MARKETS_TOOLS) {
    const hits = rawOf(t.slug, t.discovery.output.example);
    ok(hits.length === 0, `${t.slug}: the published example carries no source figure${t.slug === "coin-price-by-contract" ? " beyond the price" : ""} (${hits.join(", ") || "none"})`);
    ok(/Powered by CoinGecko \(https:\/\/www\.coingecko\.com\/en\/api\)\./.test(t.description), `${t.slug}: the description carries the source credit`);
    ok(/not a (price|market-data) feed/.test(t.description), `${t.slug}: the description says the answer is computed, not a feed`);
  }
  ok(["rwa-list", "rwa-issuers"].every((x) => !by(x) && RETIRED_TOOLS[x]?.retiredAt === "2026-12-01" && by(RETIRED_TOOLS[x].replacement)), "rwa-list and rwa-issuers are retired, each with a live replacement in this kit");
  ok(by("rwa-markets").aliases.includes("tokenized-assets-list"), "the retired list's search aliases moved to rwa-markets");
}
const slugs = new Set();
for (const t of CRYPTO_MARKETS_TOOLS) {
  ok(EXPECTED[t.slug] === t.price, `${t.slug}: priced ${t.price}`);
  ok(!slugs.has(t.slug), `${t.slug}: unique slug`); slugs.add(t.slug);
  ok(t.route === `GET /api/${t.slug}`, `${t.slug}: GET /api/${t.slug}`);
  ok(t.category === "crypto" && typeof t.handler === "function" && typeof t.name === "string" && Array.isArray(t.tags) && t.tags.length >= 3, `${t.slug}: envelope`);
  ok(t.discovery?.input && t.discovery?.inputSchema?.properties && t.discovery?.output?.example, `${t.slug}: discovery input + schema + example`);
  ok(t.discovery.output.example.source === "coingecko" && typeof t.discovery.output.example.fetchedAt === "string", `${t.slug}: example carries source + fetchedAt`);
  ok(!/\u2014/.test(t.description) && !/\u2014/.test(t.name), `${t.slug}: no em dashes`);
  ok(/cached/i.test(t.description), `${t.slug}: description notes the cache`);
}
// No slug collides with the sibling kits' CoinGecko tools.
for (const taken of ["crypto-price", "crypto-market", "crypto-history", "crypto-trending", "crypto-global", "stablecoin-peg", "price-coingecko"]) {
  ok(!slugs.has(taken), `does not duplicate existing slug ${taken}`);
}

// ----------------------------------------------------------------------------
// Key header: sent when set, absent otherwise; read at call time
// ----------------------------------------------------------------------------
const stashed = process.env.COINGECKO_API_KEY;
routes = { "/api/v3/global/decentralized_finance_defi": jsonRes(200, { data: { defi_market_cap: "1", eth_market_cap: "2", defi_to_eth_ratio: "50", trading_volume_24h: "3", defi_dominance: "4", top_coin_name: "X", top_coin_defi_dominance: 5 } }), "/api/v3/global": jsonRes(200, { data: { total_market_cap: { usd: 10 }, total_volume: { usd: 5 } } }) };
delete process.env.COINGECKO_API_KEY;
reset();
await h("global-defi")({});
ok(calls.length === 2 && calls.every((c) => !("x-cg-demo-api-key" in c.headers)), "no env key: header absent");
ok(calls[0].headers.Accept === "application/json" && /Agent402/.test(calls[0].headers["User-Agent"]), "Accept + UA headers sent");
ok(calls[0].signal && typeof calls[0].signal.aborted === "boolean", "AbortSignal attached");
process.env.COINGECKO_API_KEY = " demo-key-123 ";
reset();
await h("global-defi")({});
ok(calls.length === 2 && calls.every((c) => c.headers["x-cg-demo-api-key"] === "demo-key-123"), "env key: x-cg-demo-api-key sent (trimmed), read at call time");
ok(calls[0].url.hostname === "api.coingecko.com" && calls[0].url.pathname === "/api/v3/global/decentralized_finance_defi", "fixed upstream host + path");
if (stashed === undefined) delete process.env.COINGECKO_API_KEY; else process.env.COINGECKO_API_KEY = stashed;

// ----------------------------------------------------------------------------
// Cache: repeat call = no second fetch, cached:true, same fetchedAt; different
// input = fetch; clear = fetch
// ----------------------------------------------------------------------------
reset();
routes = { "/api/v3/exchange_rates": jsonRes(200, { rates: { btc: { name: "Bitcoin", unit: "BTC", value: 1, type: "crypto" }, usd: { name: "US Dollar", unit: "$", value: 77000, type: "fiat" }, xau: { name: "Gold", unit: "XAU", value: 22.9, type: "commodity" } } }) };
const a1 = await h("exchange-rates")({});
const a2 = await h("exchange-rates")({});
ok(calls.length === 1, "cache: identical repeat makes no second fetch");
ok(a1.cached === false && a2.cached === true && a1.fetchedAt === a2.fetchedAt, "cache: second answer flagged cached with the original fetchedAt");
ok(a2.base === "USD" && a2.count === 2 && a2.rates.map((r) => r.code).join() === "usd,xau" && a2.rates[0].rate === 1 && !a2.rates.some((r) => "perBtc" in r), "exchange-rates: fiat and commodity rows, each a cross per 1 USD; no per-BTC figure, no crypto row");
const a3 = await h("exchange-rates")({ type: "fiat" });
ok(calls.length === 1 && a3.count === 1 && a3.rates[0].code === "usd" && a3.cached === true, "exchange-rates: type filter projects from the same cached upstream answer");
const a4 = await h("exchange-rates")({ currencies: "xau,btc" });
ok(a4.count === 1 && a4.rates[0].code === "xau", "exchange-rates: currencies filter keeps fiat and commodity units only");
await throws(h("exchange-rates")({ type: "metal" }), 400, "exchange-rates: bad type");
await throws(h("exchange-rates")({ type: "crypto" }), 400, "exchange-rates: crypto rows are no longer answered", /crypto-price/);
await throws(h("exchange-rates")({ currencies: "btc" }), 422, "exchange-rates: a list naming no fiat or commodity unit");
clearCryptoMarketsCache();
await h("exchange-rates")({});
ok(calls.length === 2, "cache: cleared cache fetches again");
// exchange-rates is computed here: every rate is a cross of two of the
// table's quotes (the common unit cancels and is never answered), and a fiat
// pair is set against the ECB reference cross (one USD-based table, kept for
// 30 minutes).
{
  const table = { rates: {
    btc: { name: "Bitcoin", unit: "BTC", value: 1, type: "crypto" }, eth: { name: "Ether", unit: "ETH", value: 32, type: "crypto" },
    usd: { name: "US Dollar", unit: "$", value: 80000, type: "fiat" }, eur: { name: "Euro", unit: "E", value: 68000, type: "fiat" },
    jpy: { name: "Yen", unit: "Y", value: 12000000, type: "fiat" }, aed: { name: "Dirham", unit: "AED", value: 293800, type: "fiat" },
    xau: { name: "Gold", unit: "XAU", value: 20, type: "commodity" },
  } };
  const ecbRows = [{ date: "2026-11-20", base: "USD", quote: "EUR", rate: 0.8 }, { date: "2026-11-20", base: "USD", quote: "JPY", rate: 160 }];
  let ecb = () => jsonRes(200, ecbRows);
  const setRoutes = () => { routes = { "/api/v3/exchange_rates": jsonRes(200, table), "/v2/rates": (u) => ecb(u) }; };
  const ecbCalls = () => calls.filter((c) => c.url.hostname === "api.frankfurter.dev");
  const row = (a, code) => a.rates.find((x) => x.code === code);
  reset(); setRoutes();
  const x1 = await h("exchange-rates")({});
  ok(x1.base === "USD" && x1.referenceBase === "USD" && x1.count === 5 && row(x1, "usd").rate === 1 && row(x1, "eur").rate === 0.85 && row(x1, "xau").rate === 0.00025 && row(x1, "aed").rate === 3.6725, "exchange-rates: each rate is units of the code per 1 base (default usd), a cross of two of the table's quotes");
  ok(!row(x1, "btc") && !row(x1, "eth") && rawKeysOf(x1).length === 0 && !/68000|80000|12000000|293800|perBtc":/.test(JSON.stringify(x1)), "exchange-rates: no crypto row and none of the table's own quotes is in the answer");
  ok(x1.check === ECB_CHECK && x1.check === "ecb-reference" && x1.referenceDate === "2026-11-20" && /European Central Bank/.test(x1.referenceSource), `exchange-rates: check names the reference, with its date and source (${x1.check})`);
  ok(row(x1, "eur").referenceRate === 0.8 && row(x1, "eur").divergencePct === 6.25 && row(x1, "eur").agreement === "diverge" && row(x1, "jpy").referenceRate === 160 && row(x1, "jpy").divergencePct === -6.25, `exchange-rates: a fiat row carries the ECB cross, the gap to it in percent and the agreement word (${row(x1, "eur").divergencePct}, ${row(x1, "jpy").divergencePct})`);
  ok(row(x1, "usd").referenceRate === 1 && row(x1, "usd").divergencePct === 0 && row(x1, "usd").agreement === "agree", "exchange-rates: the base against itself is 1 with no gap");
  ok(row(x1, "xau").divergencePct === null && row(x1, "xau").agreement === null && row(x1, "aed").referenceRate === null, "exchange-rates: a commodity and a fiat the ECB does not publish carry no reference, never a number");
  ok(ecbCalls().length === 1 && ecbCalls()[0].url.searchParams.get("providers") === "ecb" && ecbCalls()[0].url.searchParams.get("base") === "USD" && !("x-cg-demo-api-key" in ecbCalls()[0].headers) && !("x-cg-pro-api-key" in ecbCalls()[0].headers), "exchange-rates: one ECB-scoped reference read, sent no market data key");
  ok(JSON.stringify(await h("exchange-rates")({ base: "usd" })) === JSON.stringify({ ...x1, cached: true }), "exchange-rates: base=usd is the default answer");
  const x2 = await h("exchange-rates")({ base: "EUR", currencies: "usd,jpy,eth" });
  ok(x2.base === "EUR" && x2.count === 2 && row(x2, "usd").rate === 1.1764706 && row(x2, "usd").referenceRate === 1.25 && row(x2, "jpy").referenceRate === 200 && row(x2, "jpy").divergencePct === -11.7647, `exchange-rates: another fiat base is crossed on both sides (${JSON.stringify(row(x2, "usd"))})`);
  ok(calls.length === 2 && x2.cached === true, "exchange-rates: a second base reads neither upstream again");
  const x3 = await h("exchange-rates")({ base: "xau" });
  ok(x3.base === "XAU" && x3.check === "ecb-reference" && x3.referenceBase === "USD" && row(x3, "usd").rate === 4000 && row(x3, "eur").referenceRate === 0.8, "exchange-rates: a commodity base answers every cross, with the fiat rows checked against USD");
  const x4 = await h("exchange-rates")({ base: "aed", type: "fiat" });
  ok(x4.check === "no-reference" && row(x4, "eur").referenceRate === null, "exchange-rates: a fiat base the ECB does not publish says no-reference");
  await throws(h("exchange-rates")({ base: "zzz" }), 400, "exchange-rates: a base outside the table", /"base" must be a fiat or commodity unit/);
  await throws(h("exchange-rates")({ base: "btc" }), 400, "exchange-rates: the BTC base is withdrawn, with the tool that answers a coin's price", /crypto-price/);
  await throws(h("exchange-rates")({ base: "BTC" }), 400, "exchange-rates: a btc base is refused with the exact fix and the accepted bases", /^use base=usd; btc is not offered as a base\. Accepted bases are fiat and commodity units \(usd, the default, eur, jpy, xau/);
  await throws(h("exchange-rates")({ base: "eth" }), 400, "exchange-rates: a crypto base is refused");
  await throws(h("exchange-rates")({ base: "u s" }), 400, "exchange-rates: a malformed base");
  // No fiat row asked: no reference read at all.
  reset(); setRoutes();
  const x5 = await h("exchange-rates")({ currencies: "xau" });
  ok(x5.check === "no-reference" && ecbCalls().length === 0, "exchange-rates: nothing to compare reads no reference");
  // The reference failing leaves the rates as they are, and is not retried at once.
  reset(); setRoutes(); ecb = () => jsonRes(500, "down");
  const x6 = await h("exchange-rates")({ base: "usd" });
  ok(x6.check === "unavailable" && row(x6, "eur").rate === 0.85 && row(x6, "eur").referenceRate === null && row(x6, "eur").divergencePct === null && !("referenceDate" in x6), "exchange-rates: a reference that cannot be read answers the rates with check unavailable");
  ok(ecbCalls().length === ECB_READ_ATTEMPTS && ECB_READ_ATTEMPTS === 2, `exchange-rates: a reference 5xx is tried once more, no further (${ecbCalls().length} reads)`);
  await h("exchange-rates")({ base: "eur" });
  ok(ecbCalls().length === ECB_READ_ATTEMPTS, "exchange-rates: a failed reference read is not tried again inside the back-off");
  // A slow day: the reference answers after about 2.2 s (measured on the
  // source); the cap per attempt holds it with room.
  ok(ECB_READ_MS >= 4_000, `exchange-rates: the reference read's cap per attempt is at least 4 s (${ECB_READ_MS} ms)`);
  const later = (ms, res) => (u) => new Promise((resolve, reject) => {
    const sig = calls[calls.length - 1].signal;
    const t = setTimeout(() => resolve(res(u)), ms);
    sig?.addEventListener("abort", () => { clearTimeout(t); reject(sig.reason); }, { once: true });
  });
  reset(); setRoutes(); ecb = later(3_000, () => jsonRes(200, ecbRows));
  const slow = await h("exchange-rates")({});
  ok(slow.check === "ecb-reference" && ecbCalls().length === 1 && row(slow, "eur").referenceRate === 0.8, `exchange-rates: a reference that answers in 3 s (past the earlier 2.5 s cap) is read on the first attempt (${slow.check}, ${ecbCalls().length} read)`);
  // An attempt our cap ends, then one that answers: the second is used.
  reset(); setRoutes();
  { let n = 0; ecb = (u) => (++n === 1 ? later(ECB_READ_MS + 5_000, () => jsonRes(200, ecbRows))(u) : jsonRes(200, ecbRows)); }
  const t0 = Date.now();
  const retried = await h("exchange-rates")({});
  ok(retried.check === "ecb-reference" && ecbCalls().length === 2 && Date.now() - t0 < ECB_READ_MS + 1_500, `exchange-rates: an attempt that did not answer within the cap is tried once more and its answer used (${ecbCalls().length} reads, ${Date.now() - t0} ms)`);
  // A 4xx is the source's answer: not retried. A ceiling that has passed starts no second attempt.
  reset(); setRoutes(); ecb = () => jsonRes(422, { message: "invalid" });
  ok((await h("exchange-rates")({})).check === "unavailable" && ecbCalls().length === 1, "exchange-rates: a reference 4xx is not retried");
  reset(); setRoutes(); ecb = () => jsonRes(503, "busy");
  const { withRunCeiling } = await import("../src/run-ceiling.js");
  const cut = await withRunCeiling(1_200, () => h("exchange-rates")({}));
  ok(cut.check === "unavailable" && ecbCalls().length === 1, `exchange-rates: under a run's ceiling too short for an optional read, no second attempt starts (${ecbCalls().length} read)`);
  reset(); setRoutes(); ecb = () => jsonRes(200, []);
  ok((await h("exchange-rates")({})).check === "unavailable", "exchange-rates: an empty reference answer is unavailable, never a comparison");
  const def = CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "exchange-rates");
  const ex = def.discovery.output.example;
  ok(ex.base === "USD" && ex.referenceBase === "USD" && ex.check === "ecb-reference" && ex.rates.every((x) => "rate" in x && "referenceRate" in x && "divergencePct" in x && "agreement" in x && x.type !== "crypto") && ex.rates.some((x) => typeof x.divergencePct === "number"), "exchange-rates: the published example shows the computed fields, fiat rows only");
  ok(def.discovery.inputSchema.properties.base && /referenceRate/.test(def.description) && /European Central Bank/.test(def.description) && /rate:/.test(x1.method) && /perBtc/.test(x1.withdrawn), "exchange-rates: schema lists base, description names the reference, the answer states its method and what was withdrawn");
  reset();
}
// different query params -> different key
reset();
routes = { "/api/v3/coins/bitcoin/ohlc": jsonRes(200, [[1787319000000, 1, 2, 0.5, 1.5], [1787320800000, 1.5, 3, 1, 2]]) };
await h("coin-ohlc")({ coin: "bitcoin", days: 1 });
await h("coin-ohlc")({ coin: "bitcoin", days: 7 });
ok(calls.length === 2 && calls[0].url.searchParams.get("days") === "1" && calls[1].url.searchParams.get("days") === "7", "cache: a different input is a different key");
// TTL expiry honoured
ok(__test.TTL.price === 60_000 && __test.TTL.list === 300_000 && __test.TTL.coinList === 600_000, "TTL classes: 60s prices, 5min lists, 10min coin list");
// The source asks that a cache be refreshed at least every 24 hours: no
// window a kit keeps one of its documents for is longer (the id lists, the
// screens' documents and the no-data memo of coin-history included).
{
  const M = await import("../src/tools/crypto-markets-kit.js");
  const S = await import("../src/tools/crypto-screens-kit.js");
  const DAY = 86_400_000;
  const windows = { ...__test.TTL, idList: M.ID_LIST_TTL_MS, historyMiss: M.HISTORY_MISS_TTL_MS, ...Object.fromEntries(Object.entries(S.SCREEN_TTL).map(([k, v]) => [`screen.${k}`, v])) };
  const over = Object.entries(windows).filter(([, ms]) => !(ms > 0 && ms <= DAY));
  ok(Object.keys(windows).length >= 12 && over.length === 0, `no cache window on the market source is longer than 24 hours (${over.map(([k, ms]) => `${k}: ${ms}`).join(", ") || `${Object.keys(windows).length} windows, longest ${maxOf(Object.values(windows)) / 3_600_000} h`})`);
}
{
  reset();
  const realNow = Date.now;
  await h("coin-ohlc")({ coin: "bitcoin", days: 1 });
  Date.now = () => realNow() + 61_000;
  try { await h("coin-ohlc")({ coin: "bitcoin", days: 1 }); } finally { Date.now = realNow; }
  ok(calls.length === 2, "cache: a 60s price entry expires after its TTL");
}

// ----------------------------------------------------------------------------
// Real-world assets (/rwas, live shapes captured 2026-09-02)
// ----------------------------------------------------------------------------
{
  reset();
  const gold = { id: "gold", symbol: "xau", name: "Gold", asset_type: "commodity", image: "https://img/gold.png", tokenized_market_data: { current_price: 4376.6, market_cap: 5219552133, total_volume: 557496353, high_24h: 4394.94, low_24h: 4289.36, price_change_24h: 42.77, price_change_percentage_24h: 0.98698, market_cap_change_24h: 44135859, market_cap_change_percentage_24h: 0.8528, last_updated: "2026-09-02T18:49:00Z" } };
  routes = {
    "/api/v3/rwas/list": jsonRes(200, [{ id: "gold", symbol: "xau", name: "Gold", asset_type: "commodity" }, { id: "nvidia", symbol: "nvda", name: "Nvidia", asset_type: "stock" }, { id: "spdr-gold", symbol: "gld", name: "SPDR Gold Shares", asset_type: "etf" }]),
    "/api/v3/rwas/markets": jsonRes(200, [gold]),
    "/api/v3/rwas/issuers/list": jsonRes(200, [{ id: "coinbase-ecosystem", name: "Coinbase" }]),
    "/api/v3/rwas/issuers/coinbase-ecosystem": jsonRes(200, { id: "coinbase-ecosystem", name: "Coinbase", market_cap: 9982908.5, market_cap_change_24h: 100918.3, volume_24h: 20001148, updated_at: "2026-09-02T17:00:00Z", tokens: [{ id: "nvidia-coinbase-tokenized-stock", symbol: "nvdac", name: "NVIDIA (Coinbase Tokenized Stock)", platforms: { base: "0xb20000000000000000000078ee7ce2fe4908108c", junk: null } }] }),
    "/api/v3/rwas/gold": jsonRes(200, { id: "gold", symbol: "xau", name: "Gold", asset_type: "commodity", image: { large: "https://img/gold-large.png" }, web_slug: "gold", last_updated: "2026-09-02T18:49:00Z" }),
  };
  // rwa-markets: a board computed over the rows read; `q` resolves a name or
  // symbol against the asset list (never answered itself).
  const m = await h("rwa-markets")({ type: "stock", order: "volume_desc", perPage: 10, currency: "eur" });
  // The last markets read (a gold row also reads its reference, the exchange-rate table).
  const marketsCall = () => calls.filter((c) => c.url.pathname === "/api/v3/rwas/markets").at(-1);
  const mu = marketsCall().url.searchParams;
  ok(mu.get("vs_currency") === "eur" && mu.get("asset_type") === "stock" && mu.get("order") === "volume_desc" && mu.get("per_page") === "10" && mu.get("page") === "1", "rwa-markets: every filter rides as a query parameter");
  const m0 = m.markets[0];
  ok(m.count === 1 && m0.symbol === "XAU" && m0.currency === "eur" && rawKeysOf(m).length === 0 && !/4376\.6|5219552133|557496353|4394\.94|4289\.36|42\.77|0\.98698|44135859|img\/gold/.test(JSON.stringify(m)), `rwa-markets: none of the row's own figures (price, cap, volume, range, changes, image) is in the answer (${rawKeysOf(m).join(", ") || "none"})`);
  ok(m0.capRank === 1 && m0.capSharePct === 100 && m0.volumeSharePct === 100 && m0.turnoverPct === 10.6809 && m0.turnoverBand === "active" && m0.move24h === "flat", `rwa-markets: rank, shares of the rows read, turnover and the move band (${m0.turnoverPct}, ${m0.move24h})`);
  ok(m0.rangePosition24hPct === 82.6 && m0.rangeWidth24hPct === 2.46 && m0.netIssuance24hPct === -0.13, `rwa-markets: the place in the 24h range, its width and net issuance (${m0.rangePosition24hPct}, ${m0.rangeWidth24hPct}, ${m0.netIssuance24hPct})`);
  ok(m.summary.rowsRead === 1 && m.summary.hhi === 10000 && m.summary.topCapSharePct === 100 && m.summary.advancingSharePct === 100 && /netIssuance24hPct/.test(m.method) && /withdrawn/.test(m.withdrawn), "rwa-markets: the summary, the method and what was withdrawn");
  await throws(h("rwa-markets")({ order: "alphabetical" }), 400, "rwa-markets: unknown order");
  await throws(h("rwa-markets")({ perPage: 500 }), 400, "rwa-markets: perPage bound");
  await throws(h("rwa-markets")({ type: "bond" }), 400, "rwa-markets: unknown type");
  const ids = await h("rwa-markets")({ ids: "gold,nvidia" });
  ok(marketsCall().url.searchParams.get("ids") === "gold,nvidia" && ids.ids.length === 2, "rwa-markets: ids list");
  const mq = await h("rwa-markets")({ q: "NVDA" });
  ok(marketsCall().url.searchParams.get("ids") === "nvidia" && mq.q === "nvda" && mq.ids.join() === "nvidia" && calls.filter((c) => c.url.pathname === "/api/v3/rwas/list").length === 1 && !("assets" in mq), "rwa-markets: q resolves a symbol to ids against the asset list (one read), and the list is not answered");
  const mq2 = await h("rwa-markets")({ q: "gold", type: "etf" });
  ok(marketsCall().url.searchParams.get("ids") === "spdr-gold" && mq2.ids.join() === "spdr-gold" && calls.filter((c) => c.url.pathname === "/api/v3/rwas/list").length === 1, "rwa-markets: q with a type keeps that type, from the cached list");
  await throws(h("rwa-markets")({ q: "zzzz" }), 422, "rwa-markets: q that matches nothing", /No tokenized asset matches/);
  const a = await h("rwa-asset")({ id: "gold" });
  ok(a.id === "gold" && a.type === "commodity" && !("image" in a) && !("webSlug" in a) && a.market?.turnoverPct === 10.6809 && a.market.move24h === "flat" && a.market.netIssuance24hPct === -0.13 && Object.keys(a.market).join() === "turnoverPct,move24h,netIssuance24hPct,tracking" && rawKeysOf(a).length === 0, "rwa-asset: identity joined with a market block computed from its row; no image, no source figure");
  ok(calls.filter((c) => c.url.pathname === "/api/v3/rwas/gold").length === 1, "rwa-asset: its metadata is read once");
  await throws(h("rwa-asset")({}), 400, "rwa-asset: id required");
  // The paid plan's one-document read (live shape 2026-12-05): the USD market
  // block, the perpetuals' totals and the tokens ride /rwas/{id}, so no
  // markets read is made; the perps and tokens blocks answer ratios and shares,
  // never the perpetuals' volume or open interest.
  const nvda = { id: "nvidia", symbol: "nvda", name: "Nvidia", asset_type: "stock", image: { large: "https://img/nv.png" },
    tokens: [
      { id: "nvda-a", symbol: "nvdax", name: "NVDA A", platforms: { solana: "So1aaa", junk: null }, issuer_details: { id: "iss-a", name: "Issuer A" }, perps_market_data: { volume_24h: 300, open_interest_24h: 77 } },
      { id: "nvda-b", symbol: "nvdab", name: "NVDA B", platforms: { ethereum: "0xbbb" }, issuer_details: { id: "iss-b", name: "Issuer B" }, perps_market_data: { volume_24h: 100, open_interest_24h: null } },
      { id: "nvda-c", symbol: "nvdac", name: "NVDA C", platforms: { base: "0xccc" }, issuer_details: { id: "iss-a", name: "Issuer A" }, perps_market_data: { volume_24h: null, open_interest_24h: null } },
    ],
    tokenized_market_data: { current_price: 133.86, market_cap: 361836347, total_volume: 156283121, high_24h: 137.52, low_24h: 130.84, price_change_24h: -1.74, price_change_percentage_24h: -1.28357, market_cap_change_24h: -16654220, market_cap_change_percentage_24h: -4.40017, last_updated: "2026-12-05T21:49:10Z" },
    perps_market_data: { volume_24h: 3615694736.78, open_interest_24h: 891185886.55 }, last_updated: "2026-12-05T21:49:10Z" };
  routes["/api/v3/rwas/nvidia"] = jsonRes(200, nvda);
  const before = calls.length;
  const nv = await h("rwa-asset")({ id: "nvidia" });
  const nvCalls = calls.slice(before);
  const nvMeta = nvCalls.find((c) => c.url.pathname === "/api/v3/rwas/nvidia");
  ok(nvCalls.length === 1 && nvMeta && ["tokenized_market_data", "perps_market_data", "tokens"].every((k) => nvMeta.url.searchParams.get(k) === "true"), `rwa-asset (paid plan): one read asks for the market block, the perpetuals and the tokens, and no markets read is made (${nvCalls.map((c) => c.url.pathname).join(", ")})`);
  ok(nv.market?.turnoverPct === 43.1917 && nv.market.move24h === "down" && nv.market.tracking === null, `rwa-asset (paid plan): the market block is computed from the document's own USD block (${JSON.stringify(nv.market)})`);
  ok(nv.perps?.perpToTokenizedVolume === 23.1355 && nv.perps.openInterestToMarketCap === 2.463 && nv.perps.perpTurnover === 4.0572, `rwa-asset: the perps block is ratios of the perpetuals to the tokenized market (${JSON.stringify(nv.perps)})`);
  ok(nv.tokens?.count === 3 && nv.tokens.issuers === 2 && nv.tokens.withPerpsCount === 2 && nv.tokens.complete === true && nv.tokens.list.map((x) => x.id).join() === "nvda-a,nvda-b,nvda-c" && nv.tokens.list[0].perpVolumeSharePct === 75 && nv.tokens.list[1].perpVolumeSharePct === 25 && nv.tokens.list[2].perpVolumeSharePct === null && nv.tokens.list[0].symbol === "NVDAX" && nv.tokens.list[0].issuer.name === "Issuer A" && !("junk" in nv.tokens.list[0].platforms), `rwa-asset: the tokens block lists each token with its issuer, contracts and share of perpetual volume (${JSON.stringify(nv.tokens.list.map((x) => x.perpVolumeSharePct))})`);
  ok(rawKeysOf(nv).length === 0 && !/3615694736|891185886|361836347|156283121|133\.86|img\/nv|"300"|open_interest|volume_24h/.test(JSON.stringify(nv)) && /perpToTokenizedVolume/.test(nv.method) && /perpetuals' volume and open interest/.test(nv.withdrawn), "rwa-asset: no figure of the source (price, cap, volume, perpetual volume or open interest) is answered; method and withdrawn name the new blocks");
  // Another currency: the document's block is USD, so the markets read gives
  // the block in the asked currency (here it has no nvidia row: market null).
  const nvEur = await h("rwa-asset")({ id: "nvidia", currency: "eur" });
  ok(calls.filter((c) => c.url.pathname === "/api/v3/rwas/markets").at(-1)?.url.searchParams.get("vs_currency") === "eur" && nvEur.market === null && nvEur.perps?.perpTurnover === 4.0572, "rwa-asset: a currency other than USD reads the markets row in that currency, never the USD block; the perps ratios stay USD over USD");
  // The Demo-plan document (gold above) carries no block: perps and tokens are null.
  ok(a.perps === null && a.tokens === null, "rwa-asset: a document without perpetuals or tokens answers both blocks null");

  // rwa-perps: the derivatives list filtered to one asset, computed per venue.
  const perp = (o) => ({ market: "V", symbol: "S", index_id: "XAU", coin_id: null, rwa_id: "gold", exchange_id: "v", price: "100", price_percentage_change_24h: 0.2, contract_type: "perpetual", index: 100, basis: 0, spread: 0.01, funding_rate: 0, open_interest: 0, volume_24h: 0, last_traded_at: 1, expired_at: null, ...o });
  routes["/api/v3/derivatives"] = jsonRes(200, [
    perp({ market: "Venue One", exchange_id: "one", symbol: "XAUUSDT", price: "101", index: 100, funding_rate: 0.01, open_interest: 600, volume_24h: 1200, price_percentage_change_24h: 2 }),
    perp({ market: "Venue Two", exchange_id: "two", symbol: "XAUTUSDT", coin_id: "tether-gold", index_id: "XAUT", price: "99", index: 100, funding_rate: -0.02, open_interest: 300, volume_24h: 300, price_percentage_change_24h: -6 }),
    perp({ market: "Venue Three", exchange_id: "three", symbol: "PAXGUSDT", coin_id: "pax-gold", price: "100", index: 100, funding_rate: 0, open_interest: 100, volume_24h: 500 }),
    perp({ market: "Venue Four", exchange_id: "four", open_interest: null, volume_24h: 1000, funding_rate: null, index: 0 }),
    perp({ market: "Other Asset", rwa_id: "silver", open_interest: 9e9, volume_24h: 9e9 }),
    perp({ market: "Dated", contract_type: "futures", open_interest: 9e9 }),
    perp({ market: "Expired", expired_at: 1700000000, open_interest: 9e9 }),
  ]);
  const p = await h("rwa-perps")({ id: "gold", limit: 3 });
  const dq = calls.filter((c) => c.url.pathname === "/api/v3/derivatives").at(-1).url.searchParams;
  ok(dq.get("rwa_ids") === "gold" && dq.get("contract_type") === "perpetual" && dq.get("per_page") === "250" && dq.get("page") === "1", "rwa-perps: the asset, the perpetual filter and the page ride as query parameters");
  ok(p.summary.venues === 4 && p.matched === 4 && p.returned === 3 && p.truncated === true && p.venues.map((v) => v.market).join() === "Venue One,Venue Two,Venue Three", `rwa-perps: only the asset's live perpetuals are kept, ranked by open interest, the list capped by limit and said so (${p.venues.map((v) => v.market).join()})`);
  const [v1, v2, v3] = p.venues;
  ok(v1.oiRank === 1 && v1.oiSharePct === 60 && v1.volumeSharePct === 40 && v1.turnover === 2 && v1.basisBps === 100 && v1.fundingSign === "positive" && v1.tracks === "underlying" && v1.token === null && v1.move24h === "up", `rwa-perps: a venue's shares, turnover, computed basis, funding sign and move band (${JSON.stringify(v1)})`);
  ok(v2.basisBps === -100 && v2.fundingSign === "negative" && v2.tracks === "token" && v2.token === "tether-gold" && v2.move24h === "sharp-down" && v3.fundingSign === "zero", "rwa-perps: a negative basis, negative and zero funding, a token-tracking contract");
  ok(p.summary.hhi === 4600 && p.summary.topVenueOiSharePct === 60 && p.summary.oiWeightedBasisBps === 30 && p.summary.basisRangeBps === 200 && p.summary.positiveFundingOiSharePct === 60 && p.summary.underlyingOiSharePct === 60 && p.summary.perpTurnover === 3 && p.summary.advancingSharePct === 75, `rwa-perps: the summary over every venue read (${JSON.stringify(p.summary)})`);
  ok(p.byToken.map((x) => `${x.token}:${x.oiSharePct}`).join() === "tether-gold:30,pax-gold:10" && p.pageFull === false, "rwa-perps: open interest by tracked token; a short page is not full");
  ok(rawKeysOf(p).length === 0 && !/"open_interest"|"funding_rate"|"index"|"price"|"basis"|9000000000|\b600\b|\b1200\b/.test(JSON.stringify(p.venues)) && /basisBps/.test(p.method) && /funding_rate/.test(p.withdrawn), "rwa-perps: none of the source's figures is answered; method and withdrawn say so");
  routes["/api/v3/derivatives"] = jsonRes(200, [perp({ rwa_id: "silver" })]);
  clearCryptoMarketsCache();
  await throws(h("rwa-perps")({ id: "gold" }), 422, "rwa-perps: an asset with no live perpetual", /No live perpetual/);
  await throws(h("rwa-perps")({}), 400, "rwa-perps: id required");
  await throws(h("rwa-perps")({ id: "gold", limit: 0 }), 400, "rwa-perps: limit bound");
  const one = await h("rwa-issuer")({ id: "coinbase-ecosystem" });
  ok(one.name === "Coinbase" && one.count === 1 && one.tokens[0].symbol === "NVDAC" && one.tokens[0].platforms.base === "0xb20000000000000000000078ee7ce2fe4908108c" && !("junk" in one.tokens[0].platforms), "rwa-issuer: tokens with contracts, empty platforms dropped");
  ok(rawKeysOf(one).length === 0 && !/9982908|100918|20001148/.test(JSON.stringify(one)) && one.turnoverPct === 200.3539 && one.turnoverBand === "heavy" && one.capChange24hPct === 1.02 && one.capMove24h === "up", `rwa-issuer: turnover and the cap change are computed; the totals are not answered (${one.turnoverPct}, ${one.capChange24hPct})`);
  ok(one.platformMix.length === 1 && one.platformMix[0].platform === "base" && one.platformMix[0].tokens === 1 && one.platformMix[0].sharePct === 100 && one.multiPlatformSharePct === 0 && /platformMix/.test(one.method), "rwa-issuer: the platform mix and the method");
  const byName = await h("rwa-issuer")({ name: "coinbase" });
  ok(byName.id === "coinbase-ecosystem" && byName.cached === true && calls.filter((c) => c.url.pathname === "/api/v3/rwas/issuers/list").length === 1 && !("issuers" in byName), "rwa-issuer: a name resolves to its id against the issuer list (one read), and the list is not answered");
  await throws(h("rwa-issuer")({ name: "nobody" }), 422, "rwa-issuer: a name that matches no issuer", /No issuer/);
  await throws(h("rwa-issuer")({}), 400, "rwa-issuer: id or name required");
  routes["/api/v3/rwas/issuers/nope"] = jsonRes(404, {});
  await throws(h("rwa-issuer")({ id: "nope" }), 422, "rwa-issuer: unknown id -> 422");
  for (const t of CRYPTO_MARKETS_TOOLS.filter((x) => x.slug.startsWith("rwa-"))) ok(!/\u2014/.test(t.description) && t.discovery.output.example.source === "coingecko" && typeof t.discovery.output.example.fetchedAt === "string", `${t.slug}: description + example envelope`);
}

// ----------------------------------------------------------------------------
// Real-world assets: tracking against the reference asset
// ----------------------------------------------------------------------------
{
  const { rwaTracking } = await import("../src/tools/crypto-markets-kit.js");
  const row = (id, type, price) => ({ id, symbol: id, name: id, asset_type: type, tokenized_market_data: { current_price: price, market_cap: 1, total_volume: 1 } });
  const rates = { rates: { btc: { value: 1, type: "crypto" }, usd: { value: 77000, type: "fiat" }, eur: { value: 66000, type: "fiat" }, xau: { value: 22.9, type: "commodity" }, xag: { value: 1540, type: "commodity" } } };
  const refOf = (per, oz) => +(per / oz).toPrecision(8);
  const premOf = (price, per, oz) => +(((price - per / oz) / (per / oz)) * 10_000).toFixed(2);
  reset();
  routes = {
    "/api/v3/rwas/markets": jsonRes(200, [row("gold", "commodity", 3400), row("silver", "commodity", 49), row("nvidia", "stock", 141.2)]),
    "/api/v3/exchange_rates": jsonRes(200, rates),
  };
  const m = await h("rwa-markets")({});
  const [g, s, n] = m.markets;
  ok(g.tracking?.reference === "XAU spot" && !("referencePrice" in g.tracking) && !JSON.stringify(m).includes(String(refOf(77000, 22.9))) && g.tracking.premiumBps === premOf(3400, 77000, 22.9), `rwa-markets: tokenized gold against the troy-ounce spot rate, the premium only (${JSON.stringify(g.tracking)})`);
  ok(g.flags.includes("off-reference") && rawKeysOf(m).length === 0 && !/"price":/.test(JSON.stringify(m)), "rwa-markets: a row far from its reference is flagged; no price is answered");
  ok(s.tracking?.reference === "XAG spot" && s.tracking.premiumBps === premOf(49, 77000, 1540), `rwa-markets: tokenized silver against its spot rate (${JSON.stringify(s.tracking)})`);
  ok(n.tracking === null, "rwa-markets: a stock carries tracking null (no listed-share price is read)");
  ok(calls.filter((c) => c.url.pathname === "/api/v3/exchange_rates").length === 1, "rwa-markets: one reference read for the whole page");
  const eur = await h("rwa-markets")({ currency: "eur" });
  ok(eur.markets[0].tracking.premiumBps === premOf(3400, 66000, 22.9) && calls.filter((c) => c.url.pathname === "/api/v3/exchange_rates").length === 1, "rwa-markets: the reference is quoted in the asked currency, from the cached table");
  reset();
  routes = { "/api/v3/rwas/markets": jsonRes(200, [row("nvidia", "stock", 141.2)]), "/api/v3/exchange_rates": jsonRes(200, rates) };
  await h("rwa-markets")({ type: "stock" });
  ok(calls.every((c) => c.url.pathname !== "/api/v3/exchange_rates"), "rwa-markets: a page with no commodity reads no reference");
  reset();
  routes = { "/api/v3/rwas/markets": jsonRes(200, [row("gold", "commodity", 3400)]), "/api/v3/exchange_rates": jsonRes(500, { error: "down" }) };
  const down = await h("rwa-markets")({});
  ok(down.count === 1 && down.markets[0].turnoverPct === 100 && down.markets[0].tracking.reference === "XAU spot" && down.markets[0].tracking.premiumBps === null, "rwa-markets: a reference that cannot be read leaves the market answer whole, with null figures");
  ok(down.markets[0].tracking.referenceStatus === "rate_table_unreadable", `rwa-markets: a null reference states why (${JSON.stringify(down.markets[0].tracking)})`);
  ok(g.tracking.referenceStatus === "read" && s.tracking.referenceStatus === "read", "rwa-markets: a read reference says it was read");
  // The race that read null in a sweep: the market read takes the minute
  // bucket's last token and the reference read behind it is refused.
  reset();
  routes = { "/api/v3/rwas/markets": jsonRes(200, [row("gold", "commodity", 3400)]), "/api/v3/exchange_rates": jsonRes(200, rates) };
  {
    const prevMax = process.env.COINGECKO_MAX_PER_MIN;
    process.env.COINGECKO_MAX_PER_MIN = "1";
    resetCgRateLimit();
    const fn = CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "rwa-markets").handler;
    const raced = await fn({});
    if (prevMax == null) delete process.env.COINGECKO_MAX_PER_MIN; else process.env.COINGECKO_MAX_PER_MIN = prevMax;
    resetCgRateLimit();
    const t = raced.markets[0].tracking;
    ok(raced.markets[0].turnoverPct === 100 && t.premiumBps === null && t.referenceStatus === "rate_table_unreadable", `rwa-markets: a reference read refused by the minute bucket reads null with its reason, never 0 (${JSON.stringify(t)})`);
  }
  // A table row that is missing, zero or not a number is not a price.
  for (const [label, table] of [
    ["no xau row", { rates: { usd: { value: 77000 } } }],
    ["no quote-currency row", { rates: { xau: { value: 22.9 } } }],
    ["a zero quote rate", { rates: { usd: { value: 0 }, xau: { value: 22.9 } } }],
    ["a zero ounce rate", { rates: { usd: { value: 77000 }, xau: { value: 0 } } }],
    ["a text rate", { rates: { usd: { value: "n/a" }, xau: { value: 22.9 } } }],
  ]) {
    reset();
    routes = { "/api/v3/rwas/markets": jsonRes(200, [row("gold", "commodity", 3400)]), "/api/v3/exchange_rates": jsonRes(200, table) };
    const t = (await h("rwa-markets")({})).markets[0].tracking;
    ok(t.premiumBps === null && t.referenceStatus === "rate_not_listed", `rwa-markets: ${label} reads null with its reason, never 0 (${JSON.stringify(t)})`);
  }
  ok(rwaTracking({ id: "gold", price: 10 }, { xau: 0 }).premiumBps === null && rwaTracking({ id: "gold", price: 10 }, { xau: 0 }).referenceStatus === "rate_not_listed", "rwaTracking: a zero reference is no reference");
  reset();
  routes = {
    "/api/v3/rwas/gold": jsonRes(200, { id: "gold", symbol: "xau", name: "Gold", asset_type: "commodity" }),
    "/api/v3/rwas/markets": jsonRes(200, [row("gold", "commodity", 3400)]),
    "/api/v3/exchange_rates": jsonRes(200, rates),
  };
  const a = await h("rwa-asset")({ id: "gold" });
  ok(a.market.tracking.premiumBps === premOf(3400, 77000, 22.9), "rwa-asset: the market row carries the same tracking");
  ok(rwaTracking({ id: "gold", price: 10 }, null).premiumBps === null && rwaTracking({ id: "tesla", price: 10 }, { xau: 1 }) === null, "rwaTracking: no table -> null figures; no reference asset -> null");
  ok(["constructor", "toString", "__proto__"].every((id) => rwaTracking({ id, price: 10 }, { xau: 1 }) === null), "rwaTracking: an id named like an object property has no reference");
}

// ----------------------------------------------------------------------------
// Status mapping (body never relayed)
// ----------------------------------------------------------------------------
reset();
routes = { "/api/v3/coins/nosuch/ohlc": jsonRes(404, { error: "coin not found" }) };
await throws(h("coin-ohlc")({ coin: "nosuch", days: 1 }), 422, "404 -> 422");
reset();
routes = { "/api/v3/coins/bitcoin/ohlc": jsonRes(429, { status: { error_code: 429, error_message: "SECRET-UPSTREAM-TEXT" } }) };
await throws(h("coin-ohlc")({ coin: "bitcoin", days: 1 }), 503, "429 -> 503 with retry hint", /retry/i);
ok(calls.length === 2, "429: exactly one retry before mapping");
try { await h("coin-ohlc")({ coin: "bitcoin", days: 1 }); } catch (e) { ok(!/SECRET-UPSTREAM-TEXT/.test(e.message), "429: upstream body not relayed"); }
reset();
let n = 0;
routes = { "/api/v3/coins/bitcoin/ohlc": () => (++n === 1 ? jsonRes(503, "down") : jsonRes(200, [[1787319000000, 1, 2, 0.5, 1.5]])) };
const rec = await h("coin-ohlc")({ coin: "bitcoin", days: 1 });
ok(rec.count === 1 && calls.length === 2, "5xx then 200: retry recovers");
reset();
routes = { "/api/v3/coins/bitcoin/ohlc": jsonRes(502, "<html>SECRET-UPSTREAM-TEXT</html>") };
await throws(h("coin-ohlc")({ coin: "bitcoin", days: 1 }), 502, "persistent 5xx -> 502", /^((?!SECRET).)*$/);
reset();
// A 200 whose body is JSON but not a document (null, a string, a number) is an
// upstream failure, never a 500, and is not kept.
for (const [label, text] of [["null", "null"], ["a string", '"busy"'], ["a number", "7"]]) {
  routes = { "/api/v3/": jsonRes(200, text) };
  for (const [slug, input] of [["coin-ohlc", { coin: "bitcoin", days: 1 }], ["coin-profile", { coin: "bitcoin" }], ["global-defi", {}], ["rwa-asset", { id: "gold" }], ["exchange-rates", {}]]) {
    reset();
    await throws(h(slug)(input), 502, `${slug}: a 200 whose body is ${label} -> 502`, /unexpected shape/);
  }
}
reset();
routes = { "/api/v3/coins/bitcoin/ohlc": jsonRes(200, [[1787319000000, 1, 2, 0.5, 1.5]]) };
ok((await h("coin-ohlc")({ coin: "bitcoin", days: 1 })).count === 1, "an unusable body is not kept: the next read answers");
reset();
routes = { "/api/v3/coins/bitcoin/market_chart/range": jsonRes(401, { error: { status: { error_code: 10012, error_message: "SECRET-UPSTREAM-TEXT" } } }) };
await throws(h("coin-history")({ coin: "bitcoin", daysAgo: 10 }), 422, "401 (plan limit) -> 422", /^((?!SECRET).)*$/);
reset();
routes = { "/api/v3/coins/bitcoin/market_chart/range": jsonRes(401, { status: { error_code: 10010, error_message: "SECRET-UPSTREAM-TEXT" } }) };
await throws(h("coin-history")({ coin: "bitcoin", daysAgo: 10 }), 503, "401 (key refused, not a plan code) -> 503 not configured", /^((?!SECRET).)*not configured((?!SECRET).)*$/);
reset();
routes = { "/api/v3/coins/bitcoin/market_chart/range": jsonRes(403, {}) };
await throws(h("coin-history")({ coin: "bitcoin", daysAgo: 10 }), 503, "403 with no recognizable code -> 503 not configured", /not configured/);
{
  // The retry is a second upstream request and takes its own token.
  reset();
  process.env.COINGECKO_MAX_PER_MIN = "1";
  resetCgRateLimit();
  routes = { "/api/v3/coins/bitcoin/ohlc": jsonRes(429, {}) };
  const raw = CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "coin-ohlc").handler;
  await throws(raw({ coin: "bitcoin", days: 1 }), 503, "429 with the bucket spent: refused");
  ok(calls.length === 1, `429 retry takes a token: one token, one upstream request (got ${calls.length})`);
  delete process.env.COINGECKO_MAX_PER_MIN;
  resetCgRateLimit();
}
reset();
routes = { "/api/v3/global/decentralized_finance_defi": jsonRes(200, "not-json") };
await throws(h("global-defi")({}), 502, "non-JSON 200 -> 502");
reset();
routes = { "/api/v3/global/decentralized_finance_defi": jsonRes(200, { nope: true }) };
await throws(h("global-defi")({}), 502, "unexpected shape -> 502");
reset();
routes = { "/api/v3/exchange_rates": () => { const e = new Error("aborted"); e.name = "TimeoutError"; throw e; } };
await throws(h("exchange-rates")({}), 503, "deadline -> 503 naming the upstream and the step", /^Market data upstream did not answer the exchange rates read within our \d+ s limit/);
reset();
// Headers answered, the body stalled past the deadline: the same 503, not "non-JSON".
routes = { "/api/v3/exchange_rates": () => ({ ...jsonRes(200, {}), json: async () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }, text: async () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; } }) };
await throws(h("exchange-rates")({}), 503, "a stalled body read -> the deadline 503", /^Market data upstream did not answer the exchange rates read within our \d+ s limit/);
reset();
routes = { "/api/v3/exchange_rates": () => { throw new Error("ECONNRESET"); } };
await throws(h("exchange-rates")({}), 503, "network error -> 503 unreachable", /^Market data upstream is unreachable from here/);
ok(calls.length === 1, "network error: no retry loop (timeout budget stays bounded)");

// ----------------------------------------------------------------------------
// Validation (400, no fetch)
// ----------------------------------------------------------------------------
reset();
routes = {};
const CASES = [
  ["coin-price-by-contract", {}, /platform/],
  ["coin-price-by-contract", { platform: "ethereum" }, /contracts/],
  ["coin-price-by-contract", { platform: "ethereum", contracts: "0xabc def" }, /contract/],
  ["coin-price-by-contract", { platform: "ethereum", contracts: Array(26).fill("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48").join(",") }, /at most 25/],
  ["coin-price-by-contract", { platform: "eth/../x", contracts: "0xabc" }, /platform/],
  ["coin-price-by-contract", { platform: "ethereum", contracts: "0xabc", currency: "U$D" }, /currency/],
  ["coin-profile", {}, /coin/],
  ["coin-profile", { coin: "bit coin" }, /coin/],
  ["coin-history", { coin: "bitcoin", date: "2020-01-01" }, /365/],
  ["coin-history", { coin: "bitcoin", date: "01/01/2026" }, /YYYY-MM-DD/],
  ["coin-history", { coin: "bitcoin", date: "2099-01-01" }, /future/],
  ["coin-history", { coin: "bitcoin", daysAgo: 0 }, /daysAgo/],
  ["coin-history", { coin: "bitcoin", daysAgo: 366 }, /daysAgo/],
  ["coin-ohlc", { coin: "bitcoin", days: 3 }, /one of/],
  ["coin-ohlc", { coin: "bitcoin", days: "max" }, /days/],
  ["coin-market-chart-range", { coin: "bitcoin", from: "2026-08-02", to: "2026-08-01" }, /before/],
  ["coin-market-chart-range", { coin: "bitcoin", from: "2020-01-01", to: "2020-01-02" }, /365/],
  ["coin-market-chart-range", { coin: "bitcoin", lookback: "3y" }, /lookback/],
  ["coin-market-chart-range", { coin: "bitcoin", from: "yesterday" }, /from/],
  ["coin-categories", { order: "volume_desc" }, /order/],
  ["coin-categories", { limit: 101 }, /limit/],
  ["exchanges", { limit: 0 }, /limit/],
  ["exchanges", { exchange: "bin ance" }, /exchange/],
  ["exchange-tickers", {}, /exchange/],
  ["exchange-tickers", { exchange: "binance", coins: Array(11).fill("bitcoin").join(",") }, /at most 10/],
  ["exchange-tickers", { exchange: "binance", limit: 101 }, /limit/],
  ["coin-search", {}, /query/],
  ["coin-search", { query: "x".repeat(65) }, /64/],
  ["coin-search", { query: "usdc", limit: 51 }, /limit/],
];
for (const [slug, input, re] of CASES) await throws(h(slug)(input), 400, `${slug} ${JSON.stringify(input).slice(0, 70)}`, re);
ok(calls.length === 0, "validation failures make no upstream call");

// ----------------------------------------------------------------------------
// Fixture shapes
// ----------------------------------------------------------------------------
reset();
routes = {
  "/api/v3/simple/token_price/ethereum": (u) => {
    ok(u.searchParams.get("contract_addresses") === "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48,0xdead" && u.searchParams.get("vs_currencies") === "eur", "coin-price-by-contract: query built");
    return jsonRes(200, { "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { eur: 0.91, eur_market_cap: 1e9, eur_24h_vol: 2e8, eur_24h_change: 0.0123456, last_updated_at: 1787404540 } });
  },
};
const tp = await h("coin-price-by-contract")({ platform: "Ethereum", contracts: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48, 0xdead", currency: "EUR" });
ok(tp.platform === "ethereum" && tp.currency === "eur" && tp.count === 1 && tp.tokens.length === 2, "coin-price-by-contract: count = priced tokens, unknown kept as null row");
ok(tp.tokens[0].contract === "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" && tp.tokens[0].price === 0.91 && tp.tokens[0].lastUpdated === "2026-08-22T13:15:40.000Z", "coin-price-by-contract: checksummed input matches lowercase upstream key + fields");
ok(tp.tokens[1].contract === "0xdead" && tp.tokens[1].price === null && tp.tokens[1].move24h === null && tp.tokens[1].stale === null, "coin-price-by-contract: unknown contract -> null fields");
// The one figure of the source's own it keeps is the price: the market cap,
// volume and 24h change are read into computed columns.
ok(rawOf("coin-price-by-contract", tp).length === 0 && !/1000000000|200000000|0\.0123/.test(JSON.stringify(tp.tokens)), `coin-price-by-contract: no source figure beyond the price (${rawOf("coin-price-by-contract", tp).join(", ") || "none"})`);
ok(tp.tokens[0].move24h === "flat" && tp.tokens[0].stale === true && Object.keys(tp.tokens[0]).join() === "contract,price,lastUpdated,stale,divergencePct,move24h", `coin-price-by-contract: the move band and staleness are computed; the row carries nothing else (${JSON.stringify(tp.tokens[0]).slice(0, 200)})`);
ok(tp.check === "usd-only" && calls.length === 1 && /divergencePct/.test(tp.method) && /marketCap, volume24h and change24hPct/.test(tp.withdrawn) && !calls[0].url.searchParams.has("include_market_cap") && !calls[0].url.searchParams.has("include_24hr_vol"), "coin-price-by-contract: a non-USD answer says usd-only and reads no reference; the market cap and volume are no longer asked for; the method and what was withdrawn are stated");
// In USD a token whose contract belongs to a coin the second source lists is
// checked against that source's oracle price.
{
  const LINK = "0x514910771AF9Ca656af840dff83E8264EcF986CA";
  const nowS = Math.floor(Date.now() / 1000);
  let hlStatus = 200, listStatus = 200;
  const setRoutes = () => { routes = {
    "/api/v3/simple/token_price/ethereum": jsonRes(200, { [LINK.toLowerCase()]: { usd: 20.2, usd_market_cap: 1.2e10, usd_24h_vol: 6e8, usd_24h_change: 7.5, last_updated_at: nowS - 20 }, "0xbeef": { usd: 3, usd_market_cap: 5e7, usd_24h_vol: 1e5, usd_24h_change: -2, last_updated_at: nowS - 20 } }),
    "/api/v3/coins/list": (u) => (u.searchParams.get("include_platform") === "true" && listStatus === 200 ? jsonRes(200, [{ id: "chainlink", symbol: "link", platforms: { ethereum: LINK.toLowerCase(), "": "" } }, { id: "unlisted-coin", symbol: "zz", platforms: { ethereum: "0xbeef" } }]) : jsonRes(listStatus === 200 ? 404 : listStatus, {})),
    "/info": () => jsonRes(hlStatus, [{ universe: [{ name: "LINK" }] }, [{ oraclePx: "20", prevDayPx: "16" }]]),
  }; };
  const freshCheck = () => { reset(); resetPriceCheck(); __hlShared.clear(); setRoutes(); };
  const raw = CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "coin-price-by-contract").handler;
  freshCheck();
  resetCgRateLimit();
  const c = await raw({ platform: "ethereum", contracts: `${LINK},0xbeef` });
  const [link, other] = c.tokens;
  ok(c.check === "hyperliquid-oracle" && link.divergencePct === 1 && !("coinId" in link) && !("agreement" in link) && !("referenceChange24hPct" in link) && !("ageSeconds" in link), `coin-price-by-contract: a token of a coin the second source lists is checked against its oracle price; the row carries the gap only (${c.check}, ${link.divergencePct})`);
  ok(other.divergencePct === null && other.price === 3 && other.move24h === "down" && link.move24h === "sharp-up" && link.stale === false, "coin-price-by-contract: a token with no reference market keeps its price with a null gap");
  ok(/^Powered by CoinGecko \(https:\/\/www\.coingecko\.com\/en\/api\)\./.test(c.credit) && /Hyperliquid/.test(c.credit) && rawOf("coin-price-by-contract", c).length === 0, `coin-price-by-contract: a checked answer credits the price source, then the second source (${c.credit})`);
  freshCheck(); resetCgRateLimit();
  const none = await raw({ platform: "ethereum", contracts: "0xbeef" });
  ok(none.check === "no-reference" && none.credit === COINGECKO_CREDIT && !calls.some((x) => x.url.hostname === "api.hyperliquid.xyz"), "coin-price-by-contract: no token with a reference market reads no second source");
  freshCheck(); listStatus = 500; setRoutes(); resetCgRateLimit();
  const unread = await raw({ platform: "ethereum", contracts: LINK });
  ok(unread.check === "unavailable" && unread.tokens[0].price === 20.2 && unread.tokens[0].divergencePct === null, "coin-price-by-contract: a contract list that cannot be read answers the price with check unavailable");
  {
    // Inside the back-off a second call (another contract, so its price is a
    // new read) does not read the list again.
    const listReads = () => calls.filter((x) => x.url.pathname === "/api/v3/coins/list").length;
    const before = listReads();
    resetCgRateLimit();
    const again = await raw({ platform: "ethereum", contracts: "0xbeef" });
    ok(before >= 1 && listReads() === before && again.check === "unavailable" && again.tokens[0].price === 3, `coin-price-by-contract: a contract list that could not be read is not read again inside its back-off (${before} -> ${listReads()})`);
  }
  freshCheck(); hlStatus = 500; setRoutes(); resetCgRateLimit();
  const down = await raw({ platform: "ethereum", contracts: LINK });
  ok(down.check === "unavailable" && down.tokens[0].price === 20.2 && down.credit === COINGECKO_CREDIT, "coin-price-by-contract: a second source that does not answer leaves the price whole, uncredited");
  resetPriceCheck(); __hlShared.clear();
}

reset();
routes = {
  "/api/v3/coins/ethereum": (u) => {
    ok(u.searchParams.get("localization") === "false" && u.searchParams.get("tickers") === "false" && u.searchParams.get("market_data") === "true", "coin-profile: trimmed upstream query");
    return jsonRes(200, {
      id: "ethereum", symbol: "eth", name: "Ethereum", market_cap_rank: 2, hashing_algorithm: "Ethash", genesis_date: "2015-07-30",
      description: { en: "Ethereum is   a global,\n open-source platform. " + "x".repeat(1000) },
      categories: ["Smart Contract Platform", null, "Layer 1 (L1)"],
      detail_platforms: { "": { decimal_place: null, contract_address: "" }, ethereum: { decimal_place: 18, contract_address: "" }, base: { decimal_place: 18, contract_address: "0x42" } },
      links: { homepage: ["", "https://www.ethereum.org/"], blockchain_site: ["https://etherscan.io/", "", "https://a", "https://b", "https://c"], repos_url: { github: ["https://github.com/ethereum/go-ethereum"] }, twitter_screen_name: "ethereum", subreddit_url: "https://www.reddit.com/r/ethereum", whitepaper: "" },
      market_data: { current_price: { usd: 2424.5, eur: 2100 }, market_cap: { usd: 2.9e11 }, fully_diluted_valuation: { usd: 2.9e11 }, total_volume: { usd: 1.4e10 }, high_24h: { usd: 2480.1 }, low_24h: { usd: 2390.2 }, price_change_percentage_24h_in_currency: { usd: 1.23456 }, price_change_percentage_7d: -3.1, price_change_percentage_30d_in_currency: { usd: 8.4 }, price_change_percentage_1y_in_currency: { usd: -12.9 }, ath: { usd: 4878.26 }, ath_date: { usd: "2021-11-10T14:24:19.604Z" }, ath_change_percentage: { usd: -50.3 }, atl: { usd: 0.432979 }, atl_date: { usd: "2015-10-20T00:00:00.000Z" }, circulating_supply: 120700000, total_supply: 120700000, max_supply: null, last_updated: "2026-08-22T13:19:00.000Z" },
      sentiment_votes_up_percentage: 71.4, watchlist_portfolio_users: 2200000,
    });
  },
};
const prof = await h("coin-profile")({ coin: "ethereum" });
ok(prof.id === "ethereum" && prof.symbol === "ETH" && prof.rank === 2 && prof.currency === "usd", "coin-profile: identity");
ok(!("description" in prof) && !/open-source platform/.test(JSON.stringify(prof)), "coin-profile: the source's description text is not answered");
ok(prof.categories.length === 2 && prof.platforms.length === 2 && prof.platforms.find((p) => p.platform === "base").contract === "0x42" && prof.platforms.find((p) => p.platform === "ethereum").contract === null, "coin-profile: categories filtered, platforms without the empty key");
ok(prof.links.homepage === "https://www.ethereum.org/" && prof.links.explorers.length === 3 && prof.links.repos.length === 1 && prof.links.twitter === "ethereum" && prof.links.whitepaper === null, "coin-profile: links picked (first non-empty, top 3 explorers)");
ok(rawKeysOf(prof).length === 0 && !/2424\.5|290000000000|14000000000|2480\.1|2390\.2|1\.2346|4878\.26|0\.432979|120700000|-50\.3|71\.4|2200000/.test(JSON.stringify(prof)), `coin-profile: none of the snapshot's own figures (price, cap, volume, range, changes, ATH, ATL, supply, votes, watchers) is in the answer (${rawKeysOf(prof).join(", ") || "none"})`);
const pm = prof.market;
ok(pm.capTier === "top-10" && pm.sizeBand === "mega" && pm.turnoverPct === 4.8276 && pm.turnoverBand === "normal" && pm.fdvToCapRatio === 1 && pm.circulatingSharePct === 100 && pm.supplyCapped === false, `coin-profile: size, turnover, dilution and the circulating share are computed (${pm.turnoverPct}, ${pm.fdvToCapRatio}, ${pm.circulatingSharePct})`);
ok(pm.rangePosition24hPct === 38.2 && pm.rangeWidth24hPct === 3.76 && pm.moves.d1 === "up" && pm.moves.d7 === "down" && pm.moves.d30 === "up" && pm.moves.y1 === "down" && pm.trend === "mixed", `coin-profile: the place in the 24h range and the moves as bands (${pm.rangePosition24hPct}, ${pm.rangeWidth24hPct}, ${JSON.stringify(pm.moves)})`);
ok(pm.athDrawdownBand === "50-80% below" && pm.athAgeDays > 1700 && pm.atlMultiple === 5599.58 && pm.atlAgeDays > 3900 && pm.lastUpdated === "2026-08-22T13:19:00.000Z" && Array.isArray(pm.flags), `coin-profile: the distance below the high as a band, days since it, the multiple of the low (${pm.athDrawdownBand}, ${pm.atlMultiple})`);
ok(prof.sentimentBand === "positive" && prof.ageDays > 4000 && /fdvToCapRatio/.test(prof.method) && /description/.test(prof.withdrawn), "coin-profile: the sentiment band, the age, the method and what was withdrawn");
ok(profileMarket({ price: 1, marketCap: 100, fullyDilutedValuation: 300, volume24h: 0.5, ath: 20, circulatingSupply: 10, totalSupply: 40, maxSupply: 50 }).flags.join() === "dilution-overhang,thin-turnover,deep-drawdown" && profileMarket({}).turnoverPct === null && profileMarket({}).trend === null, "profileMarket: flags from the ratios; nothing known reads null, never a number");
// The bundle's profile leg reads the same document for code in this process
// (the figures token-diligence computes over); no route serves it.
{
  resetCgRateLimit();
  const leg = await COIN_PROFILE_LEG.handler({ coin: "ethereum" });
  ok(calls.length === 1 && leg.market.marketCap === 2.9e11 && leg.market.volume24h === 1.4e10 && leg.market.athChangePct === -50.3 && leg.symbol === "ETH" && leg.platforms.length === 2 && leg.links.homepage === "https://www.ethereum.org/", "the profile leg hands the bundle the market figures, from the cached read");
  ok(COIN_PROFILE_LEG.price === "$0.008" && !CRYPTO_MARKETS_TOOLS.includes(COIN_PROFILE_LEG) && !("route" in COIN_PROFILE_LEG), "the profile leg is priced as coin-profile and is not a catalog entry");
}

// coin-history: one read of the series from the date to now, answered as
// what changed since the date (no price, market cap or volume of the source).
const DAY_MS = 86_400_000;
const sinceSeries = (fromSec, vals) => ({ prices: vals.map((v, k) => [fromSec * 1000 + k * DAY_MS, v]), market_caps: vals.map((v, k) => [fromSec * 1000 + k * DAY_MS, v * 1000]), total_volumes: vals.map((v, k) => [fromSec * 1000 + k * DAY_MS, 50 + k]) });
{
  // The clock is held, so both calls fall in one 5-minute step of the window's end.
  const realNow = Date.now, at = realNow();
  Date.now = () => at;
  try {
    reset();
    routes = {
      "/api/v3/coins/bitcoin/market_chart/range": (u) => {
        const from = Number(u.searchParams.get("from")), to = Number(u.searchParams.get("to"));
        ok(from % 86_400 === 0 && to % 300 === 0 && to <= at / 1000 && at / 1000 - to < 300 && u.searchParams.get("vs_currency") === "usd", `coin-history: one series read from the date (00:00 UTC) to now, its end on a 5-minute step (${from}..${to})`);
        return jsonRes(200, sinceSeries(from, [100, 120, 90, 130, 117]));
      },
    };
    const hist = await h("coin-history")({ coin: "bitcoin", daysAgo: "30" });
    const expectDate = new Date(at - 30 * DAY_MS).toISOString().slice(0, 10);
    ok(hist.id === "bitcoin" && hist.date === expectDate && hist.currency === "usd" && hist.summary.changePct === 17 && hist.summary.maxDrawdownPct === -25 && hist.summary.fromHighPct === -10, `coin-history: the return, drawdown and distance from the high since the date (daysAgo as a query string; ${JSON.stringify(hist.summary)})`);
    ok(hist.window.from === `${expectDate}T00:00:00.000Z` && hist.window.observations === 5 && hist.activity.marketCapChangePct === 17 && hist.daily.days === 5 && /return since the date/.test(hist.method), "coin-history: the window starts at the date; activity and daily blocks are computed");
    ok(!["price", "marketCap", "volume24h", "allCurrencies", "symbol", "name"].some((k) => k in hist) && /withdrawn \(raw source data\)/.test(hist.withdrawn), "coin-history: the source's snapshot fields are withdrawn and the answer says so");
    const histByDate = await h("coin-history")({ coin: "bitcoin", date: expectDate });
    ok(histByDate.cached === true && histByDate.date === expectDate && calls.length === 1, "coin-history: explicit date hits the same cache entry as daysAgo");
  } finally { Date.now = realNow; }
}
reset();
routes = { "/api/v3/coins/bitcoin/market_chart/range": jsonRes(200, { prices: [], market_caps: [], total_volumes: [] }) };
// An explicit date, so the block reads the same key at any time of day (a
// relative daysAgo moved to the next date when the clock was pushed across
// UTC midnight, and the 10-minute case below read upstream again).
const MISS_DATE = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
const OTHER_DATE = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
await throws(h("coin-history")({ coin: "bitcoin", date: MISS_DATE }), 422, "coin-history: no market data on that date -> 422 (free, never a charged empty answer)");
{
  // The miss is kept per coin and date: a repeat answers the same 422 with no
  // upstream read, even once the 5-minute read cache has dropped the document.
  const reads = calls.length;
  ok(reads === 1 && __test.historyMissSize() === 1, `coin-history: the miss read upstream once and was kept (${reads} reads)`);
  await throws(h("coin-history")({ coin: "bitcoin", date: MISS_DATE }), 422, "coin-history: a repeated miss is still 422");
  ok(calls.length === reads, "coin-history: a repeated miss reads nothing upstream");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 10 * 60_000; // past the read cache, inside the day
    await throws(h("coin-history")({ coin: "bitcoin", date: MISS_DATE }), 422, "coin-history: a miss past the read cache is still 422");
  } finally { Date.now = realNow; }
  ok(calls.length === reads, "coin-history: the miss memo outlives the read cache (no read after 10 minutes)");
  // Another date for the same coin is its own key and is read.
  routes["/api/v3/coins/bitcoin/market_chart/range"] = (u) => jsonRes(200, sinceSeries(Number(u.searchParams.get("from")), [1, 2, 3]));
  const other = await h("coin-history")({ coin: "bitcoin", date: OTHER_DATE });
  ok(other.summary.changePct === 200 && !("recorded" in other) && calls.length === reads + 1, "coin-history: another date is read and answered");
  // A series that starts later than the date holds nothing for the date itself: the same free 422.
  reset();
  routes = { "/api/v3/coins/bitcoin/market_chart/range": (u) => jsonRes(200, sinceSeries(Number(u.searchParams.get("from")) + 3 * 86_400, [1, 2, 3])) };
  await throws(h("coin-history")({ coin: "bitcoin", date: OTHER_DATE }), 422, "coin-history: a first observation days after the date -> 422");
  ok(__test.historyMissSize() === 1, "coin-history: a late first observation is kept as a miss");
  reset();
  routes = { "/api/v3/coins/bitcoin/market_chart/range": jsonRes(200, { prices: [], market_caps: [], total_volumes: [] }) };
  await throws(h("coin-history")({ coin: "bitcoin", date: MISS_DATE }), 422, "coin-history: the miss again");
  routes["/api/v3/coins/bitcoin/market_chart/range"] = (u) => jsonRes(200, sinceSeries(Number(u.searchParams.get("from")), [1, 2, 3]));
  // The memo lasts a day: once it lapses the pair is read again.
  try {
    Date.now = () => realNow() + 86_400_000 + 60_000;
    calls.length = 0;
    const again = await h("coin-history")({ coin: "bitcoin", date: MISS_DATE });
    ok(again.summary.changePct === 200 && calls.length === 1, "coin-history: a miss older than a day is read again");
  } finally { Date.now = realNow; }
  // Bounded: a flood of distinct misses never holds more than HISTORY_MISS_MAX.
  reset();
  routes = { "/api/v3/coins/bitcoin/market_chart/range": jsonRes(200, { prices: [], market_caps: [], total_volumes: [] }) };
  const { HISTORY_MISS_MAX } = await import("../src/tools/crypto-markets-kit.js");
  for (let k = 1; k <= 365; k++) await h("coin-history")({ coin: "bitcoin", daysAgo: k }).catch(() => {});
  ok(__test.historyMissSize() === Math.min(365, HISTORY_MISS_MAX) && HISTORY_MISS_MAX >= 365 && HISTORY_MISS_MAX <= 10_000, `coin-history: miss memo bounded (${__test.historyMissSize()} kept, max ${HISTORY_MISS_MAX})`);
  reset();
  ok(__test.historyMissSize() === 0, "coin-history: clearing the cache clears the miss memo");
}

reset();
routes = { "/api/v3/coins/bitcoin/ohlc": jsonRes(200, [[1787319000000, 100, 110, 90, 105], [1787320800000, 105, 120, 100, 115], [1787322600000, 115, 118, 95, 98], ["junk"]]) };
const ohlc = await h("coin-ohlc")({ coin: "BITCOIN", days: "7", currency: "Usd" });
ok(ohlc.coin === "bitcoin" && ohlc.days === 7 && ohlc.currency === "usd" && ohlc.count === 3 && ohlc.granularity === "30m", "coin-ohlc: inputs normalized, junk row dropped, granularity derived from spacing");
ok(!("bars" in ohlc) && ohlc.window.from === "2026-08-21T13:30:00.000Z" && ohlc.window.observations === 3 && ohlc.window.spacing === "30m", "coin-ohlc: no candles in the answer; the window names its times and count");
// Closes 105, 115, 98 from a first open of 100; the candles' own high 120 and low 90.
ok(ohlc.summary.changePct === -2 && ohlc.summary.fromHighPct === +((98 / 120 - 1) * 100).toFixed(4) && ohlc.summary.fromLowPct === +((98 / 90 - 1) * 100).toFixed(4) && !["first", "last", "high", "low"].some((k) => k in ohlc.summary), "coin-ohlc: summary (change from the first open, the last close against the candle extremes)");
// Up candles 2 of 3; bodies 5/20, 10/20, 17/23 of the range.
ok(ohlc.candleStats.upSharePct === 66.6667 && ohlc.candleStats.bodyPct === +(((5 / 20 + 10 / 20 + 17 / 23) / 3) * 100).toFixed(4) && ohlc.candleStats.atrPct === +(((20 / 105 + 23 / 115) / 2) * 100).toFixed(4), `coin-ohlc: candle statistics (${JSON.stringify(ohlc.candleStats)})`);
ok(calls[0].url.searchParams.get("vs_currency") === "usd" && calls[0].url.searchParams.get("days") === "7", "coin-ohlc: upstream query");
{
  // The bundle's candle leg reads the same cached document and is not a catalog entry.
  const { COIN_CANDLES_LEG } = await import("../src/tools/crypto-markets-kit.js");
  resetCgRateLimit();
  const leg = await COIN_CANDLES_LEG.handler({ coin: "bitcoin", days: 7 });
  ok(calls.length === 1 && leg.bars.length === 3 && leg.bars[0].close === 105 && leg.summary.changePct === -2 && leg.days === 7 && leg.granularity === "30m", "the in-process candle leg reads the candles once (the public read's cache) for the bundle");
  ok(!CRYPTO_MARKETS_TOOLS.includes(COIN_CANDLES_LEG) && COIN_CANDLES_LEG.route === undefined && COIN_CANDLES_LEG.price === CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "coin-ohlc").price, "the candle leg is not a catalog entry (no route) and carries coin-ohlc's price");
}

reset();
routes = {
  "/api/v3/coins/ethereum/market_chart/range": (u) => {
    const from = Number(u.searchParams.get("from")), to = Number(u.searchParams.get("to"));
    ok(to - from === 3 * 86_400 && Math.abs(to - Date.now() / 1000) < 5, "coin-market-chart-range: lookback 3d -> from/to in unix seconds ending now");
    return jsonRes(200, { prices: [[1787148000000, 1900], [1787151600000, 1950], [1787155200000, 2000]], market_caps: [[1787148000000, 1], [1787151600000, 2], [1787155200000, 3]], total_volumes: [[1787148000000, 10], [1787151600000, 20]] });
  },
};
const rng = await h("coin-market-chart-range")({ coin: "ethereum", lookback: "3d" });
ok(rng.count === 3 && rng.granularity === "1h" && !("points" in rng) && rng.summary.changePct === 5.2632 && rng.summary.fromHighPct === 0 && !["first", "last", "high", "low"].some((k) => k in rng.summary), "coin-market-chart-range: summary + derived granularity, no series");
ok(rng.activity.marketCapChangePct === 200 && rng.activity.volumeChangePct === 100 && rng.activity.turnoverMeanPct === +(((10 / 1 + 20 / 2) / 2) * 100).toFixed(4) && rng.window.observations === 3, `coin-market-chart-range: market-cap and volume changes and turnover (${JSON.stringify(rng.activity)})`);
reset();
const fromIso = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
const fromSec = Math.floor(Date.parse(fromIso + "T00:00:00Z") / 1000), toSec = fromSec + 86_400;
routes = { "/api/v3/coins/ethereum/market_chart/range": (u) => { ok(u.searchParams.get("from") === String(fromSec) && u.searchParams.get("to") === String(toSec), "coin-market-chart-range: ISO from + unix-string to -> unix seconds"); return jsonRes(200, { prices: [], market_caps: [], total_volumes: [] }); } };
const rng2 = await h("coin-market-chart-range")({ coin: "ethereum", from: fromIso, to: String(toSec) });
ok(rng2.count === 0 && rng2.summary.changePct === null && rng2.granularity === null && rng2.window.observations === 0, "coin-market-chart-range: empty series is a valid answer");
ok(rng2.summary.volatilityPct === null && rng2.summary.maxDrawdownPct === null, "coin-market-chart-range: an empty series has no volatility or drawdown, never a made-up 0");

// ----------------------------------------------------------------------------
// Series statistics: what the series tools lead with
// ----------------------------------------------------------------------------
{
  const { riskStats, lookbackAnswer } = await import("../src/tools/crypto-markets-kit.js");
  const HOUR = 3_600_000, DAY = 86_400_000;
  const sampleVol = (vals, periodsPerYear) => {
    const rets = []; for (let k = 1; k < vals.length; k++) rets.push(Math.log(vals[k] / vals[k - 1]));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    return +(Math.sqrt(rets.reduce((a, x) => a + (x - mean) ** 2, 0) / (rets.length - 1)) * Math.sqrt(periodsPerYear) * 100).toFixed(4);
  };
  const t4 = (step) => [0, step, 2 * step, 3 * step];
  const r = riskStats(t4(HOUR), [100, 120, 90, 130]);
  ok(r.maxDrawdownPct === -25, `riskStats: the fall from the running high to a later low (${r.maxDrawdownPct})`);
  ok(r.volatilityPct === sampleVol([100, 120, 90, 130], 8760), `riskStats: hourly log-return volatility annualized over 8,760 hours (${r.volatilityPct})`);
  ok(riskStats(t4(DAY), [100, 120, 90, 130]).volatilityPct === sampleVol([100, 120, 90, 130], 365), "riskStats: daily points annualize over 365 days (the median spacing)");
  ok(riskStats(t4(HOUR), [1, 2, 3, 4]).maxDrawdownPct === 0, "riskStats: a series that never fell has a 0 drawdown");
  const short = riskStats([0, HOUR], [100, 90]);
  ok(short.volatilityPct === null && short.maxDrawdownPct === -10, "riskStats: two points give a drawdown but no volatility");
  const holes = riskStats(t4(HOUR), [100, null, 0, 50]);
  ok(holes.maxDrawdownPct === -50 && holes.volatilityPct === null, "riskStats: missing and non-positive prices are skipped");
  const sum = lookbackAnswer(t4(HOUR), [100, 120, 90, 130]).summary;
  ok(!["first", "last", "high", "low"].some((k) => k in sum) && sum.changePct === 30 && sum.maxDrawdownPct === -25 && sum.fromHighPct === 0 && sum.fromLowPct === 44.4444, "lookbackAnswer: % change, the risk figures and the range position, with no value of the series");
  ok(rng.summary.maxDrawdownPct === 0 && rng.summary.volatilityPct === sampleVol([1900, 1950, 2000], 8760), `coin-market-chart-range: the summary carries volatility and drawdown of its points (${rng.summary.volatilityPct})`);
  ok(ohlc.summary.maxDrawdownPct === +((98 / 115 - 1) * 100).toFixed(4) && ohlc.summary.volatilityPct === sampleVol([105, 115, 98], 17520), `coin-ohlc: volatility and drawdown read the closes at their 30-minute spacing (${ohlc.summary.volatilityPct}, ${ohlc.summary.maxDrawdownPct})`);
  ok(typeof rng.method === "string" && /not investment advice/.test(rng.method) && typeof ohlc.method === "string" && /candleStats reads each candle/.test(ohlc.method), "history tools: the answer states its formulas and the disclaimer");
}

reset();
routes = {
  "/api/v3/coins/categories": (u) => {
    ok(u.searchParams.get("order") === "market_cap_change_24h_desc", "coin-categories: order forwarded");
    return jsonRes(200, [
      { id: "meme-token", name: "Meme", market_cap: 3.3e10, market_cap_change_24h: 7.18951, volume_24h: 8.5e9, content: "long " + "x".repeat(5000), top_3_coins_id: ["dogecoin", "shiba-inu", "memecore"], top_3_coins: ["https://coin-images/x/thumb/doge.png?1"], updated_at: "2026-08-22T13:18:16.000Z" },
      { id: "ai", name: "Artificial Intelligence (AI)", market_cap: 2e10, market_cap_change_24h: 3, volume_24h: 1e9, top_3_coins: ["https://coin-images/x/thumb/tao.png?1"], updated_at: "2026-08-22T13:18:16.000Z" },
      { id: "layer-2", name: "Layer 2 (L2)", market_cap: 1e10, market_cap_change_24h: -1, volume_24h: 5e8, top_3_coins_id: [], updated_at: null },
    ]);
  },
};
const cats = await h("coin-categories")({ order: "MARKET_CAP_CHANGE_24H_DESC", limit: 2 });
ok(cats.count === 2 && cats.totalCategories === 3 && cats.categories[0].rank === 1 && cats.categories[0].id === "meme-token" && !("topCoins" in cats.categories[0]) && !("updatedAt" in cats.categories[0]) && !/dogecoin|2026-08-22T13:18:16/.test(JSON.stringify(cats.categories)), "coin-categories: ranked rows, content stripped; the source's top-coin list and timestamp are not answered");
ok(rawKeysOf(cats).length === 0 && !/33000000000|7\.1895|8500000000|marketCapChange24hPct":/.test(JSON.stringify(cats)), `coin-categories: no category's market cap, volume or percent change is in the answer (${rawKeysOf(cats).join(", ") || "none"})`);
{
  const [meme, ai] = cats.categories;
  ok(meme.capVsLargestPct === 100 && ai.capVsLargestPct === 60.61 && meme.turnoverPct === 25.76 && meme.move24h === "sharp-up" && ai.move24h === "up", `coin-categories: size against the largest, turnover and the move band (${ai.capVsLargestPct}, ${meme.turnoverPct})`);
  ok(meme.change24hPercentile === 100 && ai.change24hPercentile === 66.7 && meme.change24hVsMedianPct === 4.19 && ai.change24hVsMedianPct === 0, `coin-categories: percentile and gap to the median by 24h move (${meme.change24hVsMedianPct}, ${ai.change24hPercentile})`);
  ok(meme.flags.join() === "leading" && ai.flags.join() === "leading" && /leading and lagging/.test(cats.method) && /topCoins and updatedAt/.test(cats.withdrawn), "coin-categories: the day's strongest categories are flagged; the method and what was withdrawn are stated");
}
ok(!("content" in cats.categories[0]) && Object.keys(cats.categories[1]).join() === "rank,id,name,capVsLargestPct,turnoverPct,move24h,change24hPercentile,change24hVsMedianPct,flags", "coin-categories: no content field; a row carries the computed columns only");
const catsQ = await h("coin-categories")({ order: "market_cap_change_24h_desc", query: "LAYER" });
ok(catsQ.cached === true && catsQ.count === 1 && catsQ.categories[0].id === "layer-2" && catsQ.categories[0].rank === 3 && catsQ.categories[0].move24h === "flat", "coin-categories: query filter keeps global rank, from cache");

reset();
const defiBody = { data: { defi_market_cap: "100000000000.5", eth_market_cap: "250000000000", defi_to_eth_ratio: "39.999", trading_volume_24h: "8000000000", defi_dominance: "4.1717", top_coin_name: "Lido Staked Ether", top_coin_defi_dominance: 20.7086236328179 } };
routes = { "/api/v3/global/decentralized_finance_defi": jsonRes(200, defiBody), "/api/v3/global": jsonRes(200, { data: { total_market_cap: { usd: 2_500_000_000_000 }, total_volume: { usd: 100_000_000_000 } } }) };
const gd = await h("global-defi")({});
ok(rawKeysOf(gd).length === 0 && !/100000000000\.5|250000000000|39\.999|4\.1717|20\.7086|defiMarketCapUsd":|defiDominancePct":/.test(JSON.stringify(gd)), `global-defi: none of the source's totals or ratios is in the answer (${rawKeysOf(gd).join(", ") || "none"})`);
ok(gd.marketTotals === "read" && gd.defiSharePct === 4 && gd.defiToEthRatioPct === 40 && gd.defiTurnoverPct === 8 && gd.turnoverBand === "active" && gd.defiVolumeSharePct === 8 && gd.relativeTurnover === 2, `global-defi: the share of the whole market, the ETH ratio, turnover and its ratio to the market's are computed here (${gd.defiSharePct}, ${gd.defiToEthRatioPct}, ${gd.relativeTurnover})`);
ok(gd.topCoin.name === "Lido Staked Ether" && gd.topCoin.concentration === "leading" && /defiSharePct/.test(gd.method) && /withdrawn/.test(gd.withdrawn), "global-defi: the top coin's concentration is a band; the method and what was withdrawn are stated");
reset();
routes = { "/api/v3/global/decentralized_finance_defi": jsonRes(200, defiBody), "/api/v3/global": jsonRes(500, {}) };
const gdAlone = await h("global-defi")({});
ok(gdAlone.marketTotals === "unavailable" && gdAlone.defiSharePct === null && gdAlone.relativeTurnover === null && gdAlone.defiToEthRatioPct === 40 && gdAlone.defiTurnoverPct === 8, "global-defi: without the whole-market totals the shares of the market are null and the DeFi-only figures stand");

reset();
routes = {
  "/api/v3/exchanges/kraken": jsonRes(200, { name: "Kraken", year_established: 2011, country: "United States", description: "Kraken   is\n an exchange.", url: "https://www.kraken.com/", centralized: true, trust_score: 10, trust_score_rank: 3, trade_volume_24h_btc: 31000.5, trade_volume_24h_btc_normalized: 30000.1, coins: 500, pairs: 1200, has_trading_incentive: false, twitter_handle: "krakenfx", facebook_url: "", reddit_url: null, telegram_url: "", tickers: [{}, {}, {}] }),
  "/api/v3/exchanges": (u) => { ok(u.searchParams.get("per_page") === "250" && u.searchParams.get("page") === "1", "exchanges: one read of the whole board"); return jsonRes(200, [{ id: "gdax", name: "Coinbase Exchange", country: "United States", year_established: 2012, trust_score: 10, trust_score_rank: 1, trade_volume_24h_btc: 30000.7, trade_volume_24h_btc_normalized: 30000.7, centralized: true, url: "https://www.coinbase.com/" }, { id: "binance", name: "Binance", country: null, year_established: 2017, trust_score: 7, trust_score_rank: 2, trade_volume_24h_btc: 100000.3, trade_volume_24h_btc_normalized: 60000.3, centralized: true, url: "https://www.binance.com/" }, { id: "kraken", name: "Kraken", country: "United States", year_established: 2011, trust_score: 4, trust_score_rank: 3, trade_volume_24h_btc: 31000.5, trade_volume_24h_btc_normalized: 10000, centralized: false, url: "https://www.kraken.com/" }]); },
};
const exl = await h("exchanges")({ limit: "2", page: "1" });
ok(exl.mode === "list" && exl.page === 1 && exl.count === 2 && exl.exchanges[0].rank === 1 && exl.exchanges[1].rank === 2 && exl.exchanges[0].id === "gdax" && exl.exchanges[1].country === null && Object.keys(exl.exchanges[0]).join() === "rank,id,name,country,yearEstablished,url,trustBand,volumeSharePct,flags", "exchanges: list mode shape, the top limit rows of the board, computed columns only");
ok(rawKeysOf(exl).length === 0 && !/30000\.7|100000\.3|60000\.3|"trustScore":|"volume24hBtc":/.test(JSON.stringify(exl)), `exchanges: no venue's volume or trust score is in the answer (${rawKeysOf(exl).join(", ") || "none"})`);
{
  const [cb, bn] = exl.exchanges;
  ok(cb.volumeSharePct === 30 && bn.volumeSharePct === 60 && !("volumeInflationPct" in bn) && bn.flags.length === 0, `exchanges: each venue's share of the board's volume (${cb.volumeSharePct}, ${bn.volumeSharePct})`);
  ok(cb.trustBand === "high" && bn.trustBand === "medium" && cb.yearEstablished === 2012, "exchanges: the trust score is a band");
  ok(exl.hhi === 4600 && /volumeSharePct/.test(exl.method) && /withdrawn/.test(exl.withdrawn), `exchanges: concentration over the board, the method and what was withdrawn (${exl.hhi})`);
  const p2 = await h("exchanges")({ limit: 2, page: 2 });
  ok(p2.count === 1 && p2.exchanges[0].id === "kraken" && p2.exchanges[0].rank === 3 && p2.exchanges[0].flags.join() === "low-trust" && p2.cached === true, "exchanges: the next page comes from the same cached board, with its absolute rank");
}
// The source's list carries the reported volume only (read 2026-12-01): the
// shares are measured on it, never null for want of a normalized figure.
{
  const keep = routes["/api/v3/exchanges"];
  routes["/api/v3/exchanges"] = () => jsonRes(200, [{ id: "a", name: "A", trust_score: 9, trade_volume_24h_btc: 300 }, { id: "b", name: "B", trust_score: 6, trade_volume_24h_btc: 100, trade_volume_24h_btc_normalized: null }]);
  clearCryptoMarketsCache();
  const rep = await h("exchanges")({ limit: 2 });
  ok(rep.exchanges[0].volumeSharePct === 75 && rep.exchanges[1].volumeSharePct === 25 && rep.hhi === 6250 && rawKeysOf(rep).length === 0, `exchanges: a read with no normalized volume (the list as the source serves it) is measured on the reported volume, never null (${rep.exchanges[0].volumeSharePct}, ${rep.hhi})`);
  routes["/api/v3/exchanges"] = keep;
  clearCryptoMarketsCache();
}
const exp = await h("exchanges")({ exchange: "Kraken" });
ok(exp.mode === "profile" && exp.exchange.id === "kraken" && !("description" in exp.exchange) && exp.exchange.tickerCount === 3 && exp.exchange.pairsPerCoin === 2.4 && exp.exchange.links.twitter === "krakenfx" && exp.exchange.links.facebook === null, "exchanges: profile mode shape, without the source's description");
ok(exp.exchange.rank === 3 && exp.exchange.onBoard === true && exp.exchange.volumeSharePct === 30 && exp.exchange.centralized === true && exp.exchange.trustBand === "high" && rawKeysOf(exp).length === 0 && !/31000\.5|30000\.1/.test(JSON.stringify(exp)), `exchanges: a profile carries the venue's place on the board, computed; none of its own volume figures (${JSON.stringify(exp.exchange).slice(0, 240)})`);
ok(!("tickers" in exp.exchange), "exchanges: profile does not relay the 70KB tickers array");

reset();
routes = {
  // The exchange's own document carries its 100 largest markets by volume; the
  // paged ticker list (/exchanges/{id}/tickers) is never read.
  "/api/v3/exchanges/binance": (u) => {
    ok([...u.searchParams.keys()].length === 0, "exchange-tickers: the exchange's document is read, with no page and no coin filter sent upstream");
    return jsonRes(200, { name: "Binance", description: "a long text the tool never reads", tickers: [
      { base: "ETH", target: "USDT", coin_id: "ethereum", target_coin_id: "tether", last: 2424.51, volume: 412000.5, converted_last: { btc: 0.0314, usd: 2424.6 }, converted_volume: { usd: 998000000 }, bid_ask_spread_percentage: 0.010004, trust_score: "green", is_anomaly: false, is_stale: false, trade_url: "https://www.binance.com/en/trade/ETH_USDT", last_traded_at: "2026-08-22T13:19:30+00:00" },
      { base: "BTC", target: "USDT", coin_id: "bitcoin", last: 77000, volume: 1, converted_last: {}, converted_volume: {}, trust_score: null, is_anomaly: true, is_stale: true },
      { base: "ETH", target: "USDC", coin_id: "ethereum", last: 2449, volume: 800, converted_last: { usd: 2449.0 }, converted_volume: { usd: 2000000 }, bid_ask_spread_percentage: 0.5, trust_score: "yellow", is_anomaly: false, is_stale: false },
      { base: "X", target: "Y" },
    ] });
  },
};
const tk = await h("exchange-tickers")({ exchange: "binance", coins: "ethereum, bitcoin", page: 1, limit: 2 });
ok(tk.exchangeName === "Binance" && tk.count === 2 && tk.coins.join() === "ethereum,bitcoin" && tk.page === 1, "exchange-tickers: limit trims, filters echoed");
ok(tk.tickersRead === 4 && tk.scope === "the exchange's 4 largest markets by volume, filtered to the coins asked for", `exchange-tickers: the answer states the markets read and the filter (${tk.scope})`);
{
  // Every market read, no coin filter: the row with no coin id is listed too.
  const all = await h("exchange-tickers")({ exchange: "binance", limit: 100 });
  ok(all.count === 4 && all.tickersRead === 4 && all.scope === "the exchange's 4 largest markets by volume" && all.tickers[3].base === "X" && all.tickers[3].coinId === null, "exchange-tickers: without coins, every market read is listed");
  const eth = await h("exchange-tickers")({ exchange: "binance", coins: "ETHEREUM", limit: 100 });
  ok(eth.count === 2 && eth.tickers.every((t) => t.coinId === "ethereum") && eth.tickersRead === 4, "exchange-tickers: coins is matched here, among the markets read");
  // One page: a page past the first is the caller's 400, before any read.
  const before = Object.keys(routes).length;
  for (const page of [2, 100]) {
    let err = null;
    try { await h("exchange-tickers")({ exchange: "binance", page }); } catch (e) { err = e; }
    ok(err?.statusCode === 400 && /"page" is 1, the only page/.test(err.message), `exchange-tickers: page=${page} is refused with the reason (${err?.statusCode})`);
  }
  let v = null;
  try { CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "exchange-tickers").validateInput({ exchange: "binance", page: 2 }); } catch (e) { v = e; }
  ok(v?.statusCode === 400 && before === Object.keys(routes).length, "exchange-tickers: the page check runs in validateInput, before payment");
  const def = CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "exchange-tickers");
  ok(def.discovery.inputSchema.properties.page.maximum === 1 && /100 largest markets by volume/.test(def.description) && !/pages of up to 100/.test(def.description), "exchange-tickers: the listing and the schema state the one page read");
}
ok(tk.tickers[0].base === "ETH" && tk.tickers[0].trust === "green" && tk.tickers[0].anomaly === false && tk.tickers[0].lastTradedAt === "2026-08-22T13:19:30.000Z" && !("tradeUrl" in tk.tickers[0]) && !("targetCoinId" in tk.tickers[0]), "exchange-tickers: ticker shape, without the source's trade link");
ok(tk.tickers[1].volumeSharePct === null && tk.tickers[1].anomaly === true && tk.tickers[1].stale === true && tk.tickers[1].trust === null && tk.tickers[1].flags.join() === "stale,anomaly", "exchange-tickers: sparse ticker -> nulls, flags boolean");
ok(rawKeysOf(tk).length === 0 && !/2424\.51|412000\.5|2424\.6|998000000|0\.0314|0\.010004|77000|lastUsd":|spreadPct":/.test(JSON.stringify(tk)), `exchange-tickers: no market's price, volume or quoted spread is in the answer (${rawKeysOf(tk).join(", ") || "none"})`);
ok(tk.tickers[0].volumeSharePct === 99.8 && tk.tickers[0].spreadBand === "tight" && tk.tickers[0].deviationVsCoinMedianBps === -50.1 && tk.tickers[0].flags.join() === "price-outlier", `exchange-tickers: share of the page's volume, the spread as a band, the price against the coin's median on the page (${tk.tickers[0].volumeSharePct}, ${tk.tickers[0].deviationVsCoinMedianBps})`);
ok(tk.hhi === 9960 && tk.count === 2 && /deviationVsCoinMedianBps/.test(tk.method) && /withdrawn/.test(tk.withdrawn), `exchange-tickers: the concentration is computed over the whole page, not the rows returned (${tk.hhi})`);

reset();
routes = { "/api/v3/search": (u) => { ok(u.searchParams.get("query") === "usd coin", "coin-search: query forwarded (whitespace collapsed)"); return jsonRes(200, { coins: [{ id: "zzz-usdc", symbol: "zusdc", name: "Z", market_cap_rank: null }, { id: "usd-coin", symbol: "usdc", name: "USDC", market_cap_rank: 6 }, { id: "other", symbol: "o", name: "O", market_cap_rank: 900 }], exchanges: [{ id: "ex1", name: "Ex One", market_type: "spot" }], icos: [], categories: [{ id: "usdc-stablecoins", name: "USDC Stablecoins" }], nfts: [{ id: "n1", symbol: "N1", name: "NFT One" }] }); } };
const srch = await h("coin-search")({ query: "  usd   coin ", limit: 2 });
ok(srch.query === "usd coin" && srch.counts.coins === 2 && srch.coins[0].id === "usd-coin" && srch.coins[0].symbol === "USDC" && srch.coins[0].capTier === "top-10" && srch.coins[0].matchType === "related" && srch.best.id === "usd-coin" && srch.best.confidence === "likely" && /matchScore/.test(srch.method) && rawKeysOf(srch).length === 0 && srch.coins[1].id === "other" && srch.counts.exchanges === 1 && srch.categories[0].id === "usdc-stablecoins" && srch.nfts[0].id === "n1", "coin-search: ranked coins (unranked last), per-group limit, groups shaped");

// The match is scored here: an exact ticker outranks a larger namesake match,
// and several coins sharing the ticker are called ambiguous.
{
  reset();
  routes = { "/api/v3/search": jsonRes(200, { coins: [{ id: "pepe-fork", symbol: "pepe", name: "Pepe Fork", market_cap_rank: 800 }, { id: "pepecoin-big", symbol: "pepecoin", name: "Pepecoin", market_cap_rank: 40 }, { id: "pepe", symbol: "pepe", name: "Pepe", market_cap_rank: 30 }, { id: "x", symbol: "x", name: "The Pepe Index", market_cap_rank: 5 }], exchanges: [{ id: "pepe", name: "Pepe Swap", market_type: "spot" }] }) };
  const s2 = await h("coin-search")({ query: "PEPE" });
  ok(s2.coins.map((c) => c.id).join() === "pepe,pepe-fork,pepecoin-big,x" && s2.coins.map((c) => c.matchType).join() === "symbol,symbol,prefix,contains" && s2.coins[0].matchScore === 100, `coin-search: ordered by the match scored here, then by market-cap place (${s2.coins.map((c) => `${c.id}:${c.matchType}`).join()})`);
  ok(s2.best.id === "pepe" && s2.best.confidence === "ambiguous" && s2.ambiguousSymbols === 2 && s2.exchanges[0].matchType === "id", "coin-search: several coins sharing the exact ticker read ambiguous, the largest named; other groups carry a match type");
  ok(matchOf("usdc", { id: "usd-coin", symbol: "USDC", name: "USDC" }).matchType === "symbol" && matchOf("usd-coin", { id: "usd-coin", symbol: "USDC", name: "USDC" }).matchScore === 95 && matchOf("zzz", {}).matchType === "related", "matchOf: ticker, id and name matches, case-insensitive; nothing matching reads related");
}

// coins-list is retired (410 to coin-search, src/retired-tools.js): the kit
// no longer serves the upstream's id list.
ok(!CRYPTO_MARKETS_TOOLS.some((t) => t.slug === "coins-list"), "coins-list: not served by the kit");
ok(RETIRED_TOOLS["coins-list"]?.replacement === "coin-search" && CRYPTO_MARKETS_TOOLS.some((t) => t.slug === "coin-search"), "coins-list: retired with coin-search, a live tool, as its replacement");

// ----------------------------------------------------------------------------
// Cache bound
// ----------------------------------------------------------------------------
reset();
routes = { "/api/v3/coins/": (u) => jsonRes(200, [[1, 1, 1, 1, 1]]) };
for (let k = 0; k < __test.MAX_ENTRIES + 5; k++) await h("coin-ohlc")({ coin: `c${k}`, days: 1 });
await h("coin-ohlc")({ coin: "c0", days: 1 });
ok(calls.length === __test.MAX_ENTRIES + 6, "cache: bounded (oldest entry evicted past MAX_ENTRIES)");

// --- the Demo-plan token bucket refuses past the per-minute budget ------------
{
  const raw = CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "coin-search").handler;
  process.env.COINGECKO_MAX_PER_MIN = "2";
  resetCgRateLimit();
  clearCryptoMarketsCache();
  let last = null;
  globalThis.fetch = async () => jsonRes(200, { coins: [] });
  for (let i = 0; i < 3; i++) {
    try { await raw({ query: `q${i}` }); last = null; } catch (e) { last = e; }
  }
  ok(last && last.statusCode === 503, "rate bucket: past the per-minute budget the caller gets 503, never a charge");
  delete process.env.COINGECKO_MAX_PER_MIN;
  resetCgRateLimit();
}

// --- the coin profile does not depend on a block CoinGecko is removing --------
// community_data and developer_data disappear from /coins/{id} on 2026-08-28.
// The sentiment figure read into a band is top-level and survives; this pins that we neither ask for
// the doomed block nor read from it.
{
  const src = readFileSync(new URL("../src/tools/crypto-markets-kit.js", import.meta.url), "utf8");
  ok(!/community_data: "true"/.test(src), "the profile call does not request the community_data block");
  ok(!/\.community_data\b/.test(src), "no field is read out of community_data");
  ok(/sentiment_votes_up_percentage/.test(src) && !/watchlist_portfolio_users/.test(src),
    "the sentiment band comes from the TOP-LEVEL field that survives the removal; the watchlist count is no longer read");
}

ok(answeredSlugs.size === CRYPTO_MARKETS_TOOLS.length, `every tool answered at least once here (${answeredSlugs.size}/${CRYPTO_MARKETS_TOOLS.length})`);
ok(uncredited.length === 0, `every answer carries the CoinGecko credit with its link (${[...new Set(uncredited)].join(", ") || "all credited"})`);
// Every answer a handler gave in this suite was read for a source figure or
// series field, at any depth (coin-price-by-contract's price excepted).
ok(rawAnswers.length === 0, `no handler answered a source figure or series field (${[...new Set(rawAnswers)].slice(0, 8).join("; ") || "none"})`);
ok(rawKeysOf({ a: [{ price: 1 }], b: { marketCap: 2, deep: { bars: [] } } }).join() === "a[].price,b.marketCap,b.deep.bars", "CONTROL: the reader finds a planted source figure at its path");
ok(rwaComputed({ id: "x", price: 1, marketCap: 100, volume24h: 0.5, change24hPct: 0, marketCapChange24hPct: 2 }, null).flags.join() === "thin-turnover,net-minting", "rwaComputed: flags from the ratios");
for (const t of CRYPTO_MARKETS_TOOLS) ok(t.discovery.output.example.credit === COINGECKO_CREDIT, `${t.slug}: published example carries the credit`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
