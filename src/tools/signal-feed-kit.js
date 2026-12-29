// signal-feed-kit - one decision-ready answer for a market bot's polling cycle:
//   perp-signal   funding regime and trend, the next funding, crowding,
//                 leverage, onchain order-book pressure, volume trend and the
//                 24h price trend for one perpetual, each a named state with
//                 the figures it was read from
//
// The answer is computed from the perpetuals tools a buyer could call one by
// one (LEGS below), run in process through their own handlers, so validation,
// pacing, staleness labels and source credit are theirs. The legs run one at
// a time (one read of the venue at a time per call), a leg the venue
// rate-limited runs once, and a leg that failed on the source's side is tried
// once more only when the pause fits the run's ceiling (the bundle-kit rules,
// src/tools/bundle-kit.js).
//
// Watch mode: every answer carries a `cursor`. A call that sends it back gets
// only the signals whose state changed since that answer (and the list of
// those that did not), at the same price: the reads are the same, the answer
// is smaller. The cursor holds only signal states this tool issued, read
// against a fixed allowlist; anything else is refused 400, uncharged.
//
// Deterministic code over the legs' answers: no model writes any part of it.
// Market facts, not investment advice.
import { DERIVATIVES_TOOLS } from "./derivatives-kit.js";
import { CRYPTO_SCREENS_TOOLS } from "./crypto-screens-kit.js";
import { namesNextCall } from "../next-call.js";
import { HYPERLIQUID_ATTRIBUTION, creditAnswers } from "../data-attribution.js";
import { withBudgetCeiling } from "../upstream-deadline.js";
import { ceilingLeftMs, CEILING_TIMER_SLACK_MS } from "../run-ceiling.js";
import { BUNDLE_DISCOUNT, BUNDLE_FLOOR_USD, unitPartsUsd, usdText } from "../bundle-pricing.js";
import { notChargedHere, runAsStep, withoutChargeClaim } from "../not-charged.js";

import { innerTool } from "../inner-tool.js";
const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const round = (v, d = 4) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The perpetuals tools one signal read runs, in the order they run. */
export const PERP_SIGNAL_LEGS = Object.freeze(["perp-funding", "perp-open-interest", "perp-basis", "perp-orderbook", "perp-klines"]);
const legBySlug = new Map(DERIVATIVES_TOOLS.map((t) => [t.slug, t]));
for (const s of PERP_SIGNAL_LEGS) if (!legBySlug.has(s)) throw new Error(`signal-feed-kit: leg tool '${s}' is not in the derivatives kit`);
const legPrice = (slug) => legBySlug.get(slug).price;

/** The price: the legs' sum less the bundle discount, rounded DOWN to $0.001.
 *  The bundle rule rounds up, which at this size gave the whole discount back:
 *  one read cost exactly what its five tools cost apart. */
export const perpSignalPriceUsd = (priceOf = legPrice) => Math.max(BUNDLE_FLOOR_USD, Math.floor(unitPartsUsd(PERP_SIGNAL_LEGS, priceOf) * (1 - BUNDLE_DISCOUNT) * 1000 + 1e-9) / 1000);

// The whole read ends inside this; a leg cut off by it fails the call, uncharged.
export const SIGNAL_CEILING_MS = 20_000;
export const LEG_RETRY_PAUSE_MS = 1_000;
const RETRYABLE = new Set([502, 503, 504]);
const statusOf = (e) => (Number.isInteger(e?.statusCode) ? e.statusCode : 502);
// The venue's own rate limit (a 429 upstream, which the leg answers as a 503
// marked rateLimited, throttled or upstreamStatus 429) is never read again
// at once: the leg runs one time.
const isThrottled = (e) => e?.rateLimited === true || e?.throttled === true || e?.upstreamStatus === 429;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLeg(slug, input, ctx) {
  for (let attempt = 0; ; attempt++) {
    try {
      // A leg is a step of this answer: its refusal makes no charge claim of
      // its own; the call's refusal makes it once (src/not-charged.js).
      return await runAsStep(() => innerTool(legBySlug.get(slug))(input, ctx));
    } catch (e) {
      const throttled = isThrottled(e);
      if (e?.ceilingCut === true) throw e;
      if (attempt < 1 && RETRYABLE.has(statusOf(e)) && !throttled && !ctx?.signal?.aborted && ceilingLeftMs() > LEG_RETRY_PAUSE_MS + CEILING_TIMER_SLACK_MS) { await pause(LEG_RETRY_PAUSE_MS); continue; }
      const status = statusOf(e);
      const caller = status < 500 && status !== 429;
      throw Object.assign(new Error(`${caller ? "" : `${slug}: `}${withoutChargeClaim(String(e?.message || "leg failed").slice(0, 300))}${notChargedHere()}`), {
        statusCode: caller ? status : status === 429 ? 503 : status, leg: slug,
        attribution: caller ? "caller" : "upstream",
        ...(Number.isInteger(e?.retryAfter) ? { retryAfter: e.retryAfter } : {}),
        ...(throttled ? { throttled: true } : {}),
      });
    }
  }
}

// ---------------------------------------------------------------- signals
// Fixed rules, published in `method` and pinned by scripts/test-signal-feed.js.
export const SIGNAL_RULES = Object.freeze({
  fundingExtremeAprPct: 50, fundingPositiveAprPct: 10, fundingTrendAprPts: 5,
  crowdedAprPct: 30, crowdedPositiveSharePct: 80,
  leverageHighOiToVolume: 3, leverageElevatedOiToVolume: 1,
  bookImbalance: 0.2, volumeSurge: 2, volumeRise: 1.25, volumeFade: 0.6, priceTrendPct: 2,
  recentHours: 6,
});
/** Each signal and the states it can take ("unknown" when a figure is missing). */
export const SIGNAL_STATES = Object.freeze({
  fundingRegime: ["extreme-positive", "positive", "neutral", "negative", "extreme-negative", "unknown"],
  fundingTrend: ["rising", "flat", "falling", "unknown"],
  nextFunding: ["rising", "steady", "falling", "unknown"],
  crowding: ["crowded-long", "none", "crowded-short", "unknown"],
  leverage: ["high", "elevated", "normal", "unknown"],
  bookPressure: ["bid-heavy", "balanced", "ask-heavy", "unknown"],
  volumeTrend: ["surging", "rising", "steady", "fading", "unknown"],
  priceTrend24h: ["up", "flat", "down", "unknown"],
});
export const SIGNAL_NAMES = Object.freeze(Object.keys(SIGNAL_STATES));

const R = SIGNAL_RULES;
function fundingRegime(apr) {
  if (apr == null) return "unknown";
  if (apr >= R.fundingExtremeAprPct) return "extreme-positive";
  if (apr >= R.fundingPositiveAprPct) return "positive";
  if (apr <= -R.fundingExtremeAprPct) return "extreme-negative";
  if (apr <= -R.fundingPositiveAprPct) return "negative";
  return "neutral";
}
const trend3 = (delta, up, mid, down) => (delta == null ? "unknown" : delta >= R.fundingTrendAprPts ? up : delta <= -R.fundingTrendAprPts ? down : mid);

/** The signals from the five legs' answers (pure; exported for the test). */
export function computeSignals({ funding, oi, basis, book, klines }) {
  const apr = num(funding?.current?.aprPct);
  const avgApr = num(funding?.stats?.avgAprPct);
  const positiveShare = num(funding?.stats?.positiveSharePct);
  const premiumBps = num(basis?.markOraclePremiumBps);
  // The venue's own next funding (the Hyperliquid row of the predicted list);
  // the other venues' rates stay in the perp-basis answer.
  const venues = Array.isArray(basis?.predictedFunding) ? basis.predictedFunding : [];
  const own = venues.find((v) => v && v.venue === "HlPerp") || null;
  const nextApr = num(own?.aprPct);
  const market = isPlainObject(oi?.market) ? oi.market : null;
  const oiUsd = num(market?.openInterestUsd);
  const vol = num(market?.volume24hUsd);
  const oiToVolume = oiUsd != null && vol != null && vol > 0 ? oiUsd / vol : null;
  const imbalance = num(book?.imbalance);
  const candles = Array.isArray(klines?.candles) ? klines.candles : [];
  const vols = candles.map((c) => num(c?.v)).filter((v) => v != null);
  const recentN = Math.min(R.recentHours, Math.max(0, vols.length - 1));
  const recent = recentN ? vols.slice(-recentN) : [];
  const prior = recentN ? vols.slice(0, vols.length - recentN) : [];
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const pm = mean(prior), rm = mean(recent);
  const volRatio = pm != null && rm != null && pm > 0 ? rm / pm : null;
  const change = num(klines?.summary?.changePct);

  return {
    fundingRegime: { state: fundingRegime(apr), aprPct: apr },
    fundingTrend: { state: trend3(apr != null && avgApr != null ? apr - avgApr : null, "rising", "flat", "falling"), currentAprPct: apr, avg24hAprPct: avgApr },
    nextFunding: { state: trend3(apr != null && nextApr != null ? nextApr - apr : null, "rising", "steady", "falling"), predictedAprPct: nextApr, nextFundingTime: typeof own?.nextFundingTime === "string" ? own.nextFundingTime : null },
    crowding: {
      state: apr == null || positiveShare == null || premiumBps == null ? "unknown"
        : apr >= R.crowdedAprPct && positiveShare >= R.crowdedPositiveSharePct && premiumBps > 0 ? "crowded-long"
          : apr <= -R.crowdedAprPct && positiveShare <= 100 - R.crowdedPositiveSharePct && premiumBps < 0 ? "crowded-short" : "none",
      positiveSharePct: positiveShare, premiumBps,
    },
    leverage: {
      state: oiToVolume == null ? "unknown" : oiToVolume >= R.leverageHighOiToVolume ? "high" : oiToVolume >= R.leverageElevatedOiToVolume ? "elevated" : "normal",
      oiToVolume: round(oiToVolume, 4), openInterestUsd: oiUsd, shareOfTotalPct: num(market?.shareOfTotalPct),
    },
    bookPressure: {
      state: imbalance == null ? "unknown" : imbalance >= R.bookImbalance ? "bid-heavy" : imbalance <= -R.bookImbalance ? "ask-heavy" : "balanced",
      imbalance, spreadBps: num(book?.spreadBps),
    },
    volumeTrend: {
      state: volRatio == null ? "unknown" : volRatio >= R.volumeSurge ? "surging" : volRatio >= R.volumeRise ? "rising" : volRatio <= R.volumeFade ? "fading" : "steady",
      recentToPriorRatio: round(volRatio, 4), recentHours: recentN,
    },
    priceTrend24h: { state: change == null ? "unknown" : change >= R.priceTrendPct ? "up" : change <= -R.priceTrendPct ? "down" : "flat", changePct: change },
  };
}

export const PERP_SIGNAL_METHOD = `fundingRegime bands the current annualized funding: extreme at ${R.fundingExtremeAprPct}% or more either way, positive or negative at ${R.fundingPositiveAprPct}% or more, neutral between. fundingTrend compares it with the 24-hour average (${R.fundingTrendAprPts} points or more is rising or falling); nextFunding compares the venue's predicted next rate with the current one on the same rule. crowding is crowded-long when funding is ${R.crowdedAprPct}% or more, ${R.crowdedPositiveSharePct}% or more of the last 24 hourly prints were positive and the mark trades above the oracle (crowded-short is the mirror). leverage is open interest over 24h volume: high at ${R.leverageHighOiToVolume} or more, elevated at ${R.leverageElevatedOiToVolume} or more. bookPressure reads the onchain order book's bid/ask imbalance within 10 levels (${R.bookImbalance} or more either way). volumeTrend is the mean hourly volume of the last ${R.recentHours} hours over the hours before them (surging at ${R.volumeSurge}x, rising at ${R.volumeRise}x, fading at ${R.volumeFade}x or less). priceTrend24h is the 24-hour change (${R.priceTrendPct}% or more either way). Market facts only; nothing here is investment advice.`;

// ---------------------------------------------------------------- cursor
const CURSOR_PREFIX = "ps1.";
export const CURSOR_MAX_CHARS = 600;
const COIN_RE = /^[A-Za-z0-9:_\-.@]{1,32}$/;
/** The cursor an answer carries: the coin, the time and each signal's state. */
export function encodeCursor(coin, atMs, signals) {
  const s = {};
  for (const name of SIGNAL_NAMES) s[name] = signals[name].state;
  return CURSOR_PREFIX + Buffer.from(JSON.stringify({ c: coin, t: atMs, s }), "utf8").toString("base64url");
}
const cursorRefusal = () => bad(`"cursor" is not one this tool issued: send the cursor field of an earlier perp-signal answer as it came, or leave it out for the full answer.${notChargedHere()}`);
/** The states a cursor carries ({ coin, atMs, states }), or a 400 for anything
 *  this tool did not issue. Only the fixed signal names and states are read. */
export function decodeCursor(raw) {
  // Past the published maxLength the refusal says so, apart from the form
  // refusal, so a caller sizing a value reads the cap it hit.
  if (typeof raw === "string" && raw.length > CURSOR_MAX_CHARS) throw bad(`"cursor" is longer than the ${CURSOR_MAX_CHARS} characters a cursor this tool issues can be: send the cursor field of an earlier perp-signal answer as it came, or leave it out for the full answer.${notChargedHere()}`);
  if (typeof raw !== "string" || !raw.startsWith(CURSOR_PREFIX)) throw cursorRefusal();
  const body = raw.slice(CURSOR_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) throw cursorRefusal();
  let v;
  try { v = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { throw cursorRefusal(); }
  if (!isPlainObject(v) || !isPlainObject(v.s) || typeof v.c !== "string" || !COIN_RE.test(v.c) || !Number.isSafeInteger(v.t) || v.t < 0 || v.t > Date.now() + 60_000) throw cursorRefusal();
  const keys = Object.keys(v);
  if (keys.some((k) => k !== "c" && k !== "t" && k !== "s")) throw cursorRefusal();
  const states = {};
  for (const [name, state] of Object.entries(v.s)) {
    if (!Object.hasOwn(SIGNAL_STATES, name) || typeof state !== "string" || !SIGNAL_STATES[name].includes(state)) throw cursorRefusal();
    states[name] = state;
  }
  return { coin: v.c, atMs: v.t, states };
}

// ---------------------------------------------------------------- handler
function takeCoin(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw bad('"coin" is required (a perp ticker such as "BTC", "ETH" or "SOL")');
  const s = raw.trim();
  if (!COIN_RE.test(s)) throw bad('"coin" must be a perp ticker such as "BTC" or "kPEPE"');
  return s;
}
/** The input checks of perp-signal, run before payment and before any source is read. */
function readPerpSignalInput(input) {
  const i = isPlainObject(input) ? input : {};
  const coinIn = takeCoin(i.coin);
  const hasCursor = i.cursor !== undefined && i.cursor !== null && i.cursor !== "";
  const prev = hasCursor ? decodeCursor(i.cursor) : null;
  if (prev && prev.coin.toLowerCase() !== coinIn.toLowerCase()) throw bad(`"cursor" was issued for ${prev.coin}, not ${coinIn}: send the cursor of an answer for the same coin.${notChargedHere()}`);
  return { coinIn, prev };
}

async function perpSignal(input = {}, ctx) {
  const { coinIn, prev } = readPerpSignalInput(input);

  const legs = await withBudgetCeiling(SIGNAL_CEILING_MS, async () => {
    const funding = await runLeg("perp-funding", { coin: coinIn, limit: 24 }, ctx);
    const coin = typeof funding?.coin === "string" ? funding.coin : coinIn;
    const oi = await runLeg("perp-open-interest", { coin }, ctx);
    const basis = await runLeg("perp-basis", { coin }, ctx);
    const book = await runLeg("perp-orderbook", { coin, depth: 10 }, ctx);
    const klines = await runLeg("perp-klines", { coin, interval: "1h", limit: 24 }, ctx);
    return { coin, funding, oi, basis, book, klines };
  });
  const signals = computeSignals(legs);
  const now = Date.now();
  const stale = Object.values(legs).filter((a) => isPlainObject(a) && a.stale === true);
  const staleFields = stale.length
    ? { stale: true, dataAsOf: stale.map((a) => a.dataAsOf).filter((d) => typeof d === "string").sort()[0] ?? null, staleLegs: stale.length }
    : {};
  const head = { product: "perp-signal", coin: legs.coin, generatedAt: new Date(now).toISOString(), markPx: num(legs.funding?.markPx) };
  const tail = { cursor: encodeCursor(legs.coin, now, signals), source: "computed from Hyperliquid perpetuals funding, open interest, basis, onchain order book and hourly candles", ...staleFields };
  if (!prev) return { ...head, signals, method: PERP_SIGNAL_METHOD, ...tail };
  const changed = SIGNAL_NAMES.filter((n) => prev.states[n] !== signals[n].state);
  const only = {};
  for (const n of changed) only[n] = { ...signals[n], previous: prev.states[n] ?? null };
  return {
    ...head,
    watch: { since: new Date(prev.atMs).toISOString(), changed, unchanged: SIGNAL_NAMES.filter((n) => !changed.includes(n)) },
    signals: only,
    ...tail,
  };
}

// ---------------------------------------------------------------- catalog
const EXAMPLE_SIGNALS = {
  fundingRegime: { state: "positive", aprPct: 10.95 },
  fundingTrend: { state: "flat", currentAprPct: 10.95, avg24hAprPct: 9.8 },
  nextFunding: { state: "steady", predictedAprPct: 10.95, nextFundingTime: "2026-12-10T13:00:00.000Z" },
  crowding: { state: "none", positiveSharePct: 91.67, premiumBps: 4.01 },
  leverage: { state: "normal", oiToVolume: 0.5934, openInterestUsd: 2776803000, shareOfTotalPct: 29.2 },
  bookPressure: { state: "balanced", imbalance: 0.185, spreadBps: 0.129 },
  volumeTrend: { state: "rising", recentToPriorRatio: 1.31, recentHours: 6 },
  priceTrend24h: { state: "flat", changePct: 0.39 },
};

export const SIGNAL_FEED_TOOLS = [
  {
    route: "POST /api/perp-signal",
    name: "Perp signal for market bots",
    slug: "perp-signal",
    category: "crypto",
    price: usdText(perpSignalPriceUsd()),
    upstreamHosts: ["api.hyperliquid.xyz"],
    description:
      `One read of a perpetual for a bot's polling cycle: eight named states your rule acts on, each with its figures and a fixed rule (method). Funding regime (extreme at ${SIGNAL_RULES.fundingExtremeAprPct}% a year) and trend, next funding, crowding (funding, positive prints and mark premium together), leverage (open interest over volume), onchain order-book pressure, volume trend and 24h price trend. Send the answer's cursor back and only the states that changed return, at the same price; none is a buy or sell call. Computed from the five perpetuals tools it runs (${PERP_SIGNAL_LEGS.join(", ")}) for less than the five cost apart. Deterministic code over Hyperliquid public data, no model; market facts, not investment advice.`,
    tags: ["crypto", "derivatives", "perpetuals", "funding", "open-interest", "signals", "trading-bot", "polling", "hyperliquid"],
    discovery: {
      bodyType: "json",
      // What the 402's sample leaves to /openapi.json?tool=<slug>, which every full answer
      // carries: whole, the sample was over its room and listed as a pointer,
      // so a buyer saw no answer before paying. Three of the eight signals
      // stay, as a full answer states them.
      listingOmitsOutputFields: ["product", "generatedAt", "method", "source", "cursor", "signals.fundingTrend", "signals.nextFunding", "signals.leverage", "signals.volumeTrend", "signals.priceTrend24h"],
      input: { coin: "BTC" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 32, description: "Perp ticker, e.g. BTC, ETH, SOL (case-insensitive)." },
          cursor: { type: "string", maxLength: CURSOR_MAX_CHARS, description: "The cursor field of an earlier answer for the same coin. With it, only the signals whose state changed since that answer are returned (watch mode), at the same price." },
        },
        required: ["coin"],
      },
      output: {
        example: {
          product: "perp-signal", coin: "BTC", generatedAt: "2026-12-10T12:00:00.000Z", markPx: 77267,
          signals: EXAMPLE_SIGNALS,
          method: PERP_SIGNAL_METHOD,
          cursor: encodeCursor("BTC", Date.parse("2026-12-10T12:00:00.000Z"), EXAMPLE_SIGNALS),
          source: "computed from Hyperliquid perpetuals funding, open interest, basis, onchain order book and hourly candles",
        },
      },
    },
    validateInput: readPerpSignalInput,
    handler: perpSignal,
  },
];
// The answer is built from Hyperliquid's public info API alone, credited by
// name and link on every answer (src/data-attribution.js).
for (const t of SIGNAL_FEED_TOOLS) creditAnswers(t, HYPERLIQUID_ATTRIBUTION);

// The raw reads name this one as their next call. The coin goes
// with it where the answer is from the venue this tool reads; funding-screener
// covers every venue, so its coin goes along only when that venue is in it.
const coinNamed = (a) => a.coin ?? a.market?.coin ?? a.markets?.[0]?.coin ?? a.highest?.[0]?.coin ?? null;
const coinOnVenue = (a) => (typeof a.coin === "string" && [...(a.highest || []), ...(a.lowest || [])].some((r) => /^hyperliquid\b/i.test(String(r?.venue || ""))) ? a.coin : null);
export const NEXT_CALL_FROM = Object.freeze(["perp-funding", "perp-basis", "perp-funding-screener", "perp-open-interest", "perp-klines", "funding-screener"]);
for (const slug of NEXT_CALL_FROM) {
  const raw = legBySlug.get(slug) || CRYPTO_SCREENS_TOOLS.find((t) => t.slug === slug);
  if (!raw) throw new Error(`signal-feed-kit: '${slug}' is in no kit`);
  namesNextCall(raw, SIGNAL_FEED_TOOLS[0], slug === "funding-screener" ? coinOnVenue : coinNamed);
}
