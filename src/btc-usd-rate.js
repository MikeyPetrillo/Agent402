// The BTC/USD rate a Lightning price is quoted at, read on a timer.
//
// A route's USD price becomes whole satoshis at mint: ceil(usd / rate * 1e8),
// never less than 1. The rate is the median of the sources read inside the
// freshness window (two sources today: the market-data aggregator the crypto
// tools already read, and the on-chain perp exchange's oracle price the price
// check already reads, both under their reviewed terms). A read is refused
// when it is outside a sane band, when two fresh sources disagree by more than
// RATE_MAX_SPREAD, or when it moved more than RATE_MAX_STEP from the last good
// rate inside one refresh. With no fresh rate the Lightning option is left out
// of every 402 (the other ways to pay are unchanged) and the `lightningRate`
// status word reads stale.
//
// No rate is ever typed in code or tests: suites inject their own sources.
import { maxOf, minOf } from "./spread-safe.js";
import { upstreamFetch, bodyUnderDeadline } from "./upstream-deadline.js";
import { cgBase, cgKeyHeaders } from "./tools/coingecko-endpoint.js";
import { cgTake } from "./tools/coingecko-rate.js";
import { hlSharedInfo } from "./tools/hyperliquid-shared.js";

export const RATE_REFRESH_MS = 5 * 60_000;
/** A rate older than this is not used to price anything. */
export const RATE_MAX_AGE_MS = 15 * 60_000;
/** Two fresh sources further apart than this (fraction of their median) are not used. */
export const RATE_MAX_SPREAD = 0.02;
/** A new rate further than this from the last good one (fraction) is held back for one more read. */
export const RATE_MAX_STEP = 0.15;
// A band no real rate leaves: a source answering outside it is broken.
const SANE_MIN = 1_000, SANE_MAX = 100_000_000;
const READ_MS = 4_000;
export const SATS_PER_BTC = 100_000_000;

/** Whole satoshis for a USD amount at a rate (USD per BTC): rounded UP, at least 1. */
export function usdToSats(usd, rate) {
  const u = Number(usd), r = Number(rate);
  if (!(u > 0) || !(r > 0)) return null;
  // Integer arithmetic on micro-dollars and cents of rate keeps the ceil exact.
  const microUsd = BigInt(Math.round(u * 1e6));
  const rateCents = BigInt(Math.round(r * 100));
  const num = microUsd * BigInt(SATS_PER_BTC) * 100n;
  const den = rateCents * 1_000_000n;
  const sats = (num + den - 1n) / den;
  return Number(sats < 1n ? 1n : sats);
}
/** The USD value of whole satoshis at a rate. */
export function satsToUsd(sats, rate) {
  const s = Number(sats), r = Number(rate);
  if (!(s >= 0) || !(r > 0)) return null;
  return (s / SATS_PER_BTC) * r;
}

// The aggregator read draws from the one CoinGecko budget every kit shares
// (src/tools/coingecko-rate.js: the minute bucket and COINGECKO_DAILY_MAX).
// A spent budget is a source that did not answer: the rate is taken from the
// other source, or left stale, as on an upstream error.
async function readCoinGecko() {
  const why = await cgTake(Date.now());
  if (why) throw new Error(`aggregator budget spent (${why})`);
  const ctx = { label: "BTC rate", step: "aggregator", timeoutMs: READ_MS, budget: null, tag: "[btc-rate]" };
  const res = await upstreamFetch(`${cgBase()}/simple/price?ids=bitcoin&vs_currencies=usd&include_last_updated_at=true`, { headers: { Accept: "application/json", ...cgKeyHeaders() } }, ctx);
  if (!res.ok) throw new Error(`aggregator HTTP ${res.status}`);
  const j = JSON.parse(await bodyUnderDeadline(res.text(), ctx));
  const px = Number(j?.bitcoin?.usd);
  const at = Number(j?.bitcoin?.last_updated_at) * 1000;
  return { usd: px, at: Number.isFinite(at) && at > 0 ? at : Date.now() };
}
async function readPerpOracle() {
  const doc = await hlSharedInfo({ type: "metaAndAssetCtxs" }, async (payload) => {
    const ctx = { label: "BTC rate", step: "oracle", timeoutMs: READ_MS, budget: null, tag: "[btc-rate]" };
    const res = await upstreamFetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(payload) }, ctx);
    if (!res.ok) throw new Error(`oracle HTTP ${res.status}`);
    return JSON.parse(await bodyUnderDeadline(res.text(), ctx));
  });
  const universe = Array.isArray(doc) ? doc[0]?.universe : null;
  const ctxs = Array.isArray(doc) ? doc[1] : null;
  const k = Array.isArray(universe) ? universe.findIndex((u) => u?.name === "BTC" && !u.isDelisted) : -1;
  const px = k >= 0 && Array.isArray(ctxs) ? Number(ctxs[k]?.oraclePx) : NaN;
  return { usd: px, at: Date.now() };
}
export const DEFAULT_RATE_SOURCES = Object.freeze([{ name: "aggregator", read: readCoinGecko }, { name: "oracle", read: readPerpOracle }]);

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/**
 * A rate holder. `sources` is a list of { name, read: async () => ({ usd, at }) }.
 * current() is { usd, at, sources } while fresh, else null. Never throws.
 */
export function createBtcUsdRate({ sources = DEFAULT_RATE_SOURCES, now = () => Date.now(), maxAgeMs = RATE_MAX_AGE_MS, log = (l) => console.warn(l) } = {}) {
  let good = null;          // { usd, at, sources }
  let pendingStep = null;   // a big move waiting for a second read to confirm it
  let lastError = null;
  let timer = null;
  async function refresh() {
    const t = now();
    const reads = await Promise.all(sources.map(async (s) => {
      try {
        const r = await s.read();
        const usd = Number(r?.usd), at = Number(r?.at);
        if (!(usd >= SANE_MIN && usd <= SANE_MAX)) return null;
        if (!Number.isFinite(at) || t - at > maxAgeMs) return null;
        return { name: s.name, usd, at };
      } catch { return null; }
    }));
    const fresh = reads.filter(Boolean);
    if (!fresh.length) { lastError = "no source answered"; return current(); }
    const mid = median(fresh.map((r) => r.usd));
    if (fresh.length > 1 && (maxOf(fresh.map((r) => r.usd)) - minOf(fresh.map((r) => r.usd))) / mid > RATE_MAX_SPREAD) {
      lastError = "sources disagree"; log(`[btc-rate] sources disagree; rate not refreshed`);
      return current();
    }
    if (good && Math.abs(mid - good.usd) / good.usd > RATE_MAX_STEP) {
      // A large move is taken only when a second read confirms it.
      if (!pendingStep || Math.abs(mid - pendingStep) / pendingStep > RATE_MAX_SPREAD) {
        pendingStep = mid; lastError = "large move held for a second read";
        return current();
      }
    }
    pendingStep = null; lastError = null;
    good = { usd: mid, at: minOf(fresh.map((r) => r.at)), sources: fresh.length };
    return current();
  }
  function current() {
    if (!good || now() - good.at > maxAgeMs) return null;
    return { ...good };
  }
  return {
    refresh,
    current,
    /** fresh | stale (status word). */
    word: () => (current() ? "fresh" : "stale"),
    lastError: () => lastError,
    start(intervalMs = RATE_REFRESH_MS) {
      if (timer) return;
      void refresh();
      timer = setInterval(() => { void refresh(); }, intervalMs);
      timer.unref?.();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

let shared = null;
/** The process's one rate holder (started by the Lightning mount). */
export function btcUsdRate() { return (shared ||= createBtcUsdRate()); }
/** Tests: replace the process's holder. */
export function __setBtcUsdRateForTests(holder) { shared = holder; }
