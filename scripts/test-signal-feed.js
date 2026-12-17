// scripts/test-signal-feed.js
// Offline tests for src/tools/signal-feed-kit.js (perp-signal). No network:
// globalThis.fetch answers Hyperliquid's info API from fixtures. Pins
//   - the catalog entry: price derived from the legs, wallet-only, a fixed
//     price (session-eligible shape), the published example's field set;
//   - the answer on fixture data: every example field present, the states the
//     fixed rules give, the legs run one at a time;
//   - watch mode: a cursor round-trips, an unchanged read returns no signal,
//     a changed one returns only it with its previous state;
//   - cursor refusals (tampered, another coin, oversized, unknown state, an
//     extra key) answer 400 before any egress;
//   - the venue's rate limit runs a leg once; a 5xx leg is tried once more.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { SIGNAL_FEED_TOOLS, PERP_SIGNAL_LEGS, computeSignals, decodeCursor, encodeCursor, SIGNAL_NAMES, SIGNAL_STATES, SIGNAL_RULES, CURSOR_MAX_CHARS, perpSignalPriceUsd } from "../src/tools/signal-feed-kit.js";
import { DERIVATIVES_TOOLS, __test } from "../src/tools/derivatives-kit.js";
import { unitPartsUsd, usdText } from "../src/bundle-pricing.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { __hlShared } from "../src/tools/hyperliquid-shared.js";

let fail = 0, pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
const tool = SIGNAL_FEED_TOOLS.find((t) => t.slug === "perp-signal");
const run = (input) => tool.handler(input);
async function status(p) { try { await p; return 200; } catch (e) { return e.statusCode ?? 500; } }

// ---------------------------------------------------------------- fixtures
const NOW = Date.now();
const META = { universe: [{ szDecimals: 5, name: "BTC", maxLeverage: 40 }, { szDecimals: 4, name: "ETH", maxLeverage: 25 }] };
const CTXS = [
  { funding: "0.0000125", openInterest: "36000", prevDayPx: "76968.0", dayNtlVlm: "4679441788.67", premium: "0.00038842", oraclePx: "77236.0", markPx: "77267.0", midPx: "77266.5" },
  { funding: "-0.00005", openInterest: "754447", prevDayPx: "2380.3", dayNtlVlm: "3396726206.45", premium: "-0.0002", oraclePx: "2428.77", markPx: "2429.3", midPx: "2429.35" },
];
const FUNDING_HISTORY = Array.from({ length: 30 }, (_, k) => ({ coin: "BTC", fundingRate: "0.0000125", premium: "0.0001", time: NOW - (30 - k) * 3_600_000 }));
let candleVolume = (k) => (k >= 18 ? 30 : 10); // the last 6 hours triple the rest: surging
const candles = () => Array.from({ length: 24 }, (_, k) => ({ t: NOW - (24 - k) * 3_600_000, o: String(77000), c: String(k === 23 ? 77300 : 77000), h: "77400", l: "76900", v: String(candleVolume(k)), n: 100 }));
let BOOK = { coin: "BTC", time: NOW, levels: [[{ px: "77279.0", sz: "3.0", n: 10 }], [{ px: "77280.0", sz: "1.0", n: 4 }]] };
const PREDICTED = [["BTC", [["HlPerp", { fundingRate: "0.0000125", nextFundingTime: NOW + 600_000, fundingIntervalHours: 1 }]]]];

let mode = "ok";
const calls = [];
let inFlight = 0, maxInFlight = 0;
const res = (status, body) => ({ status, ok: status < 400, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u !== __test.HL_INFO) throw new Error(`unexpected egress in test: ${u}`);
  const body = JSON.parse(opts.body);
  calls.push(body.type);
  inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
  try {
    await new Promise((r) => setTimeout(r, 2));
    if (mode === "l2-429" && body.type === "l2Book") return res(429, "slow down");
    if (mode === "l2-500" && body.type === "l2Book") return res(500, "Internal Error");
    switch (body.type) {
      case "metaAndAssetCtxs": return res(200, [META, CTXS]);
      case "meta": return res(200, META);
      case "fundingHistory": return res(200, FUNDING_HISTORY.filter((f) => f.time >= body.startTime));
      case "candleSnapshot": return res(200, candles());
      case "l2Book": return res(200, BOOK);
      case "predictedFundings": return res(200, PREDICTED);
      default: return res(422, "bad type");
    }
  } finally { inFlight--; }
};
const reset = () => { calls.length = 0; maxInFlight = 0; __test.resetMetaCache(); __hlShared.clear(); };

// ---------------------------------------------------------------- catalog
const legPrice = (s) => DERIVATIVES_TOOLS.find((t) => t.slug === s).price;
ok(tool.price === usdText(perpSignalPriceUsd(legPrice)), `price is derived from its legs (${tool.price})`);
ok(Number(tool.price.slice(1)) < unitPartsUsd(PERP_SIGNAL_LEGS, legPrice) - 1e-9, `one read costs less than its five tools apart (${tool.price} against ${usdText(unitPartsUsd(PERP_SIGNAL_LEGS, legPrice))})`);
ok(tool.quote === undefined && tool.tierQuote === undefined && !tool.modelBacked, "a fixed price, not metered and not model-backed (the session-eligible shape)");
ok(WALLET_ONLY_SLUGS.has("perp-signal"), "wallet-only (it reaches the network on its own example)");
{
  // The session predicate's parts (server.js mppSessionEligible): none rules it out.
  const { isLongRunningSlug, spendsBeforeSettlement } = await import("../src/composite-spend-guard.js");
  const { paysThirdParty } = await import("../src/third-party-routes.js");
  const { defHasLastingEffect } = await import("../src/hangup-forgiveness.js");
  const { x402EvmOnly } = await import("../src/rails.js");
  ok(!isLongRunningSlug("perp-signal") && !spendsBeforeSettlement(tool) && !paysThirdParty(tool) && !defHasLastingEffect(tool) && !x402EvmOnly(tool), "session-eligible: not long-running, no spend before settlement, no outside seller, no lasting effect, every rail");
}
ok(JSON.stringify(tool.upstreamHosts) === JSON.stringify(["api.hyperliquid.xyz"]), "declares the host its legs read");
ok(/no model/.test(tool.description) && /not investment advice/.test(tool.description) && !/—/.test(tool.description), "description: deterministic, not advice, no em dash");
ok(PERP_SIGNAL_LEGS.every((s) => DERIVATIVES_TOOLS.some((t) => t.slug === s)), "every leg is a catalog perpetuals tool");

const paths = (v, p = "") => {
  if (Array.isArray(v)) return [p + "[]", ...(v.length ? paths(v[0], p + "[]") : [])];
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => [p ? `${p}.${k}` : k, ...paths(x, p ? `${p}.${k}` : k)]);
  return [];
};

// ---------------------------------------------------------------- full answer
reset();
const full = await run({ coin: "btc" });
const exPaths = new Set(paths(tool.discovery.output.example));
const gotPaths = new Set(paths(full));
const missing = [...exPaths].filter((p) => !gotPaths.has(p));
ok(missing.length === 0, `the answer carries every field of the published example${missing.length ? `: missing ${missing.join(", ")}` : ""}`);
ok(full.coin === "BTC" && full.product === "perp-signal" && typeof full.credit === "string", "coin resolved, product named, source credited");
ok(maxInFlight === 1, `legs run one at a time (most in flight at once: ${maxInFlight})`);
ok(full.signals.fundingRegime.state === "positive" && full.signals.fundingTrend.state === "flat" && full.signals.nextFunding.state === "steady", "funding signals from the fixture");
ok(full.signals.crowding.state === "none", "crowding: funding under the crowded band reads none");
ok(full.signals.bookPressure.state === "bid-heavy" && full.signals.bookPressure.imbalance > SIGNAL_RULES.bookImbalance, "book pressure: a bid-heavy onchain book");
ok(full.signals.volumeTrend.state === "surging" && full.signals.volumeTrend.recentHours === SIGNAL_RULES.recentHours, "volume trend: the last hours triple the rest");
ok(full.signals.leverage.state === "normal" && full.signals.priceTrend24h.state === "flat", "leverage and price trend");
ok(SIGNAL_NAMES.every((n) => SIGNAL_STATES[n].includes(full.signals[n].state)), "every state is one the tool names");

// ---------------------------------------------------------------- watch mode
reset();
const same = await run({ coin: "BTC", cursor: full.cursor });
ok(same.watch && same.watch.changed.length === 0 && same.watch.unchanged.length === SIGNAL_NAMES.length && Object.keys(same.signals).length === 0, "watch: nothing changed, no signal returned");
ok(typeof same.cursor === "string" && same.cursor !== full.cursor && !("method" in same), "watch: a fresh cursor, the smaller answer");
BOOK = { coin: "BTC", time: NOW, levels: [[{ px: "77279.0", sz: "1.0", n: 10 }], [{ px: "77280.0", sz: "3.0", n: 4 }]] };
reset();
const moved = await run({ coin: "BTC", cursor: same.cursor });
ok(JSON.stringify(moved.watch.changed) === JSON.stringify(["bookPressure"]) && moved.signals.bookPressure.state === "ask-heavy" && moved.signals.bookPressure.previous === "bid-heavy" && Object.keys(moved.signals).length === 1, "watch: only the changed signal, with its previous state");
ok(calls.length > 0, "watch mode makes the same reads (same price, smaller answer)");

// ---------------------------------------------------------------- cursor refusals
const tamper = (c) => { const v = JSON.parse(Buffer.from(c.slice(4), "base64url").toString()); return v; };
const enc = (v) => "ps1." + Buffer.from(JSON.stringify(v)).toString("base64url");
const base = tamper(full.cursor);
const refusals = [
  ["garbage", "not-a-cursor"],
  ["bad base64", "ps1.***"],
  ["not JSON", "ps1." + Buffer.from("{nope").toString("base64url")],
  ["another coin", full.cursor],
  ["unknown state", enc({ ...base, s: { ...base.s, crowding: "very-crowded" } })],
  ["unknown signal", enc({ ...base, s: { ...base.s, mood: "up" } })],
  ["extra key", enc({ ...base, x: 1 })],
  ["future time", enc({ ...base, t: Date.now() + 3_600_000 })],
  ["oversized", "ps1." + "A".repeat(CURSOR_MAX_CHARS)],
  ["not a string", { a: 1 }],
];
for (const [label, cursor] of refusals) {
  reset();
  const coin = label === "another coin" ? "ETH" : "BTC";
  const s = await status(run({ coin, cursor }));
  ok(s === 400 && calls.length === 0, `cursor ${label}: 400 before any read (status ${s}, reads ${calls.length})`);
}
ok(decodeCursor(encodeCursor("BTC", 1, full.signals)).states.bookPressure === full.signals.bookPressure.state, "a cursor this tool issued decodes");
for (const [label, input] of [["no coin", {}], ["coin object", { coin: { toString: 1 } }], ["coin too long", { coin: "X".repeat(33) }]]) {
  reset();
  const s = await status(run(input));
  ok(s === 400 && calls.length === 0, `${label}: 400 before any read`);
}

// ---------------------------------------------------------------- source failures
const l2Reads = () => calls.filter((t) => t === "l2Book").length;
const aloneReads = async (m) => { reset(); mode = m; await DERIVATIVES_TOOLS.find((t) => t.slug === "perp-orderbook").handler({ coin: "BTC" }).catch(() => {}); return l2Reads(); };
const alone429 = await aloneReads("l2-429");
reset(); mode = "l2-429";
const e429 = await run({ coin: "BTC" }).catch((e) => e);
ok(e429.statusCode === 503 && e429.throttled === true && e429.leg === "perp-orderbook", `the venue's rate limit: 503 naming the leg, marked throttled (${e429.statusCode})`);
ok(l2Reads() === alone429, `a rate-limited leg runs once (${l2Reads()} reads, the tool alone makes ${alone429})`);
const alone500 = await aloneReads("l2-500");
reset(); mode = "l2-500";
const e500 = await run({ coin: "BTC" }).catch((e) => e);
ok(e500.statusCode === 502 && l2Reads() === 2 * alone500, `a 5xx leg is tried once more, then 502 (${e500.statusCode}, ${l2Reads()} reads, alone ${alone500})`);
mode = "ok";

// ---------------------------------------------------------------- pure rules
const S = (o) => computeSignals(o);
ok(S({ funding: { current: { aprPct: 60 }, stats: { avgAprPct: 40, positiveSharePct: 90 } }, basis: { markOraclePremiumBps: 3 } }).crowding.state === "crowded-long", "crowded-long: high funding, mostly positive prints, mark over oracle");
ok(S({ funding: { current: { aprPct: -60 }, stats: { avgAprPct: -40, positiveSharePct: 5 } }, basis: { markOraclePremiumBps: -3 } }).crowding.state === "crowded-short", "crowded-short: the mirror");
ok(S({ funding: { current: { aprPct: -60 }, stats: { avgAprPct: -40 } } }).fundingRegime.state === "extreme-negative", "extreme-negative regime");
ok(S({}).fundingRegime.state === "unknown" && S({}).leverage.state === "unknown" && S({}).volumeTrend.state === "unknown", "missing figures read unknown, never a guess");
ok(S({ oi: { market: { openInterestUsd: 400, volume24hUsd: 100 } } }).leverage.state === "high", "leverage high at open interest 3x volume or more");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
