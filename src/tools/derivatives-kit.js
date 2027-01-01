// Derivatives kit - crypto perpetuals market data from a public, keyless API.
// Perp data (funding, open interest, mark/oracle, candles, order book,
// predicted funding) comes from the Hyperliquid info API.
//
// Every handler validates its inputs (400), bounds list sizes (limit <= 500),
// ends a read at its deadline as a 503 naming the upstream and the step
// (src/upstream-deadline.js), maps upstream 5xx to 502 and 429 to 503, and never
// relays an upstream error body to the buyer. Output is compact JSON with
// `source` + `fetchedAt` on every response.
//
// All tools are wallet-only (every call egresses). Offline coverage:
// scripts/test-derivatives-kit.js (stubbed fetch).

import { maxOf, minOf } from "../spread-safe.js";
import { upstreamFetch, bodyUnderDeadline, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { sourceField } from "./source-field.js";
import { hlSharedInfo, labelHlStaleness, HL_HISTORY_TTL_MS, __hlShared } from "./hyperliquid-shared.js";
import { creditAnswers, HYPERLIQUID_ATTRIBUTION } from "../data-attribution.js";
import { markResaleCleared } from "../resale-terms.js";
// The reads answered in 0.1 to 1 s when measured (2026-10-14).
const TIMEOUT_MS = 10_000;
const HL_INFO = "https://api.hyperliquid.xyz/info";
const UA = "Mozilla/5.0 (compatible; Agent402/1.0; +https://agent402.tools)";

const MAX_LIMIT = 500;
const HOURS_PER_YEAR = 24 * 365;
export const META_TTL_MS = 5 * 60_000;

// Hyperliquid candle intervals -> milliseconds (their documented set).
const INTERVALS = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "8h": 28_800_000, "12h": 43_200_000,
  "1d": 86_400_000, "3d": 259_200_000, "1w": 604_800_000, "1M": 2_592_000_000,
};

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round = (v, d = 6) => (v == null || !Number.isFinite(v) ? null : Number(v.toFixed(d)));
const nowIso = () => new Date().toISOString();

// --- input helpers ---------------------------------------------------------
function takeLimit(raw, dflt, max = MAX_LIMIT) {
  if (raw == null || raw === "") return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw bad(`"limit" must be an integer between 1 and ${max}`);
  return n;
}

function takeCoinInput(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw bad('"coin" is required (e.g. "BTC", "ETH", "SOL")');
  const s = raw.trim();
  if (s.length > 32) throw bad('"coin" too long');
  if (!/^[A-Za-z0-9:_\-.@]+$/.test(s)) throw bad('"coin" must be a perp ticker such as "BTC" or "kPEPE"');
  return s;
}

// --- egress -----------------------------------------------------------------
// One transport wrapper. Returns { status, text } so the helpers can read
// non-2xx bodies (Hyperliquid answers 500 "null" for unknown coins).
async function rawFetch(url, { method = "GET", body, label, step = "data" }) {
  const ctx = { label, step, timeoutMs: TIMEOUT_MS, tag: "[derivatives]" };
  const res = await upstreamFetch(url, {
    method,
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body,
  }, ctx);
  let text = "";
  try { text = await bodyUnderDeadline(res.text(), ctx); } catch (err) { if (err?.statusCode) throw err; text = ""; }
  if (res.status === 429) throw Object.assign(bad(`${label} rate limit reached upstream - retry shortly`, 503), { rateLimited: true, retryAfter: 5 });
  return { status: res.status, text };
}

function parseJson(text, label) {
  try { return JSON.parse(text); }
  catch { throw bad(`${label} returned a non-JSON response`, 502); }
}

// Hyperliquid info endpoint. Unknown coins come back as HTTP 500 "null"
// (candleSnapshot, fundingHistory) or HTTP 200 "null" (l2Book); both are
// "no such market" to a buyer, not an outage.
// Universe-wide documents (metaAndAssetCtxs, meta, predictedFundings, the
// HIP-3 listings) go through the cache this kit shares with the other
// Hyperliquid kit: one IP budget upstream, so one cache here
// (src/tools/hyperliquid-shared.js). Everything else reads straight through.
function hlInfo(payload) { return hlSharedInfo(payload, hlInfoDirect); }

/** The hours between funding payments on Binance's and Bybit's USDT contract
 *  for each coin, as Hyperliquid's predictedFundings states them:
 *  { BTC: { binance: 8, bybit: 8 }, KPEPE: { bybit: 4 } }, coins in capitals.
 *  A venue with no figure is left out. Kept 30 minutes: a venue changes a
 *  contract's hours rarely, and announces it. */
const VENUE_HOURS_TTL_MS = 30 * 60_000;
export function venueFundingIntervals() {
  return hlSharedInfo({ type: "predictedFundings" }, async (payload) => {
    // A refusal here is never the caller's input: this read takes none of it.
    const rows = await hlInfoDirect(payload).catch((e) => { throw e?.statusCode === 422 ? bad("Hyperliquid refused the read of venue funding intervals - try again later", 502) : e; });
    const out = Object.create(null);
    for (const entry of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) continue;
      const at = {};
      for (const [venue, v] of entry[1].filter(Array.isArray)) {
        const key = venue === "BinPerp" ? "binance" : venue === "BybitPerp" ? "bybit" : null, hours = num(v?.fundingIntervalHours);
        if (key && hours > 0 && hours <= 24) at[key] = hours;
      }
      if (Object.keys(at).length) out[entry[0].toUpperCase()] = at;
    }
    if (!Object.keys(out).length) throw bad("Hyperliquid returned no funding intervals - try again later", 502);
    return out;
  }, { cacheKey: "venue-funding-hours", ttlMs: VENUE_HOURS_TTL_MS });
}

async function hlInfoDirect(payload) {
  const { status, text } = await rawFetch(HL_INFO, { method: "POST", body: JSON.stringify(payload), label: "Hyperliquid", step: String(payload?.type || "info") });
  const trimmed = text.trim();
  if (status >= 500) {
    if (trimmed === "null") throw bad("Hyperliquid has no market for that coin", 422);
    throw bad(`Hyperliquid upstream HTTP ${status} - try again later`, 502);
  }
  if (status >= 400) throw bad("Hyperliquid rejected the request (check coin / interval)", 422);
  const json = parseJson(trimmed, "Hyperliquid");
  if (json == null) throw bad("Hyperliquid has no market for that coin", 422);
  return json;
}

// --- Hyperliquid helpers ----------------------------------------------------
// HIP-3 builder-deployed perp dexs (hyperliquid.gitbook.io "Info endpoint >
// Perpetuals", read 2026-09-18): every dex-scoped read takes `dex` beside
// `type`; the native dex is the empty name and index 0 of `perpDexs` is null.
// Probed live the same day: an unknown dex answers HTTP 500 "null" on `meta`
// (the same shape hlInfo already maps to 422 for an unknown coin), so the
// dex tools re-word that refusal rather than spend a listing call to
// pre-validate. Names seen live are 2-4 lowercase letters (xyz, flx, vntl,
// hyna, km, abcd, cash, para, mkts, io); the shape check is deliberately
// looser than that so a new dex still answers.
const DEX_RE = /^[a-z0-9]{1,12}$/;
function takeDex(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw bad('"dex" is required (a HIP-3 perp dex name such as "xyz"; list them with perp-dexs)');
  const s = raw.trim().toLowerCase();
  if (!DEX_RE.test(s)) throw bad('"dex" must be a short alphanumeric dex name such as "xyz"');
  return s;
}
async function dexInfo(dex, payload) {
  try {
    return await hlInfo({ ...payload, dex });
  } catch (e) {
    if (e?.statusCode === 422) throw bad(`Unknown perp dex "${dex}" - list the builder-deployed dexs with perp-dexs`, 422);
    throw e;
  }
}

// metaAndAssetCtxs -> [{universe:[{name, szDecimals, maxLeverage, isDelisted?}], ...}, [ctx...]]
// ctx: {funding, openInterest, prevDayPx, dayNtlVlm, premium, oraclePx, markPx, midPx, impactPxs}
// With `dex` the same document describes one HIP-3 dex: coin names carry the
// dex prefix (`xyz:TSLA`), and universe rows may add growthMode, onlyIsolated,
// marginMode and deployerFeeScale (probed live 2026-09-18).
async function perpMarketsDoc(dex = null) {
  const json = dex ? await dexInfo(dex, { type: "metaAndAssetCtxs" }) : await hlInfo({ type: "metaAndAssetCtxs" });
  const universe = json?.[0]?.universe;
  const ctxs = json?.[1];
  if (!Array.isArray(universe) || !Array.isArray(ctxs)) throw bad("Hyperliquid returned an unexpected response shape", 502);
  const rows = [];
  for (let i = 0; i < universe.length; i++) {
    const u = universe[i];
    const c = ctxs[i];
    if (!u || !c || u.isDelisted) continue;
    const markPx = num(c.markPx);
    const oraclePx = num(c.oraclePx);
    const prevDayPx = num(c.prevDayPx);
    const fundingHourly = num(c.funding);
    const openInterest = num(c.openInterest);
    rows.push({
      coin: u.name,
      markPx,
      oraclePx,
      midPx: num(c.midPx),
      prevDayPx,
      change24hPct: markPx != null && prevDayPx ? round(((markPx - prevDayPx) / prevDayPx) * 100, 4) : null,
      fundingHourly,
      funding8h: fundingHourly != null ? round(fundingHourly * 8, 8) : null,
      fundingAprPct: fundingHourly != null ? round(fundingHourly * HOURS_PER_YEAR * 100, 4) : null,
      openInterest,
      openInterestUsd: openInterest != null && markPx != null ? round(openInterest * markPx, 2) : null,
      volume24hUsd: round(num(c.dayNtlVlm), 2),
      premiumPct: c.premium != null ? round(num(c.premium) * 100, 6) : null,
      maxLeverage: num(u.maxLeverage),
      szDecimals: num(u.szDecimals),
      ...(dex ? {
        dex,
        growthMode: u.growthMode ?? null,
        onlyIsolated: u.onlyIsolated === true,
        marginMode: u.marginMode ?? null,
        deployerFeeScale: num(u.deployerFeeScale),
      } : {}),
    });
  }
  // Probed live 2026-09-18: six of the ten builder dexs carry ONLY delisted
  // rows (flx 16/16, vntl 15/15, hyna 25/25, km 23/23, cash 17/17, abcd 1/1),
  // so a dex answering zero markets is usually a dex that wound down, not an
  // outage - the count rides back so the answer can say which.
  const delisted = universe.filter((u) => u && u.isDelisted).length;
  return { rows, delisted, collateralToken: numOrNull(json[0].collateralToken) };
}
async function perpMarkets(dex = null) { return (await perpMarketsDoc(dex)).rows; }

// allPerpMetas -> [nativeMeta, dexMeta, ...] in perpDexs order; each carries
// a universe whose coin names are prefixed `<dex>:`. Counted by PREFIX rather
// than by position so a reordering upstream cannot mislabel a dex.
function marketCountsByDex(allMetas) {
  const out = new Map();
  if (!Array.isArray(allMetas)) return out;
  for (const meta of allMetas) {
    for (const u of meta?.universe || []) {
      const name = String(u?.name || "");
      const i = name.indexOf(":");
      if (i <= 0) continue;
      const dex = name.slice(0, i);
      const row = out.get(dex) || { markets: 0, activeMarkets: 0, delistedMarkets: 0 };
      row.markets++;
      if (u.isDelisted) row.delistedMarkets++; else row.activeMarkets++;
      out.set(dex, row);
    }
  }
  return out;
}

// --- HIP-3 shapers (pure; pinned in scripts/test-derivatives-kit.js) --------
// `perpDexs` -> [null, {name, fullName, deployer, oracleUpdater, feeRecipient,
// assetToStreamingOiCap:[[coin, cap]], subDeployers?, assetToFundingMultiplier,
// assetToFundingInterestRate, assetToFundingClamp}, ...]. The null at index 0
// is the native dex, which is not builder-deployed and is not a row here.
// `num(null)` is 0 (Number(null)); these shapers keep the absent-reads-null
// rule, so null and undefined are read before num() sees them.
const numOrNull = (v) => (v == null ? null : num(v));
function pairsToRows(pairs, valueKey) {
  if (!Array.isArray(pairs)) return [];
  return pairs
    .filter((p) => Array.isArray(p) && p.length >= 2 && p[0] != null)
    .map((p) => ({ coin: String(p[0]), [valueKey]: numOrNull(p[1]) }));
}
function shapePerpDex(d) {
  const caps = pairsToRows(d?.assetToStreamingOiCap, "oiCapUsd");
  const capTotal = caps.reduce((a, r) => a + (r.oiCapUsd ?? 0), 0);
  return {
    dex: d?.name ?? null,
    fullName: d?.fullName ?? null,
    deployer: d?.deployer ?? null,
    oracleUpdater: d?.oracleUpdater ?? null,
    feeRecipient: d?.feeRecipient ?? null,
    subDeployers: Array.isArray(d?.subDeployers) ? d.subDeployers.length : null,
    assetsWithOiCap: caps.length,
    totalStreamingOiCapUsd: caps.length ? round(capTotal, 2) : null,
    fundingMultipliers: pairsToRows(d?.assetToFundingMultiplier, "multiplier").length,
  };
}
function shapeDeployAuction(a) {
  if (!a || typeof a !== "object") return null;
  const start = numOrNull(a.startTimeSeconds);
  const dur = numOrNull(a.durationSeconds);
  return {
    startTime: start == null ? null : new Date(start * 1000).toISOString(),
    endTime: start == null || dur == null ? null : new Date((start + dur) * 1000).toISOString(),
    durationSeconds: dur,
    startGas: numOrNull(a.startGas),
    currentGas: numOrNull(a.currentGas),
    endGas: numOrNull(a.endGas),
    // currentGas is null between auctions (probed live 2026-09-18).
    active: a.currentGas != null,
  };
}

// Case-insensitive coin resolution against the live universe. Cached 5 min so
// the single-coin tools pay one validation call per window, not per request.
let metaCache = { at: 0, names: null };
async function resolveCoin(rawInput, rows = null) {
  const want = takeCoinInput(rawInput);
  if (rows) {
    const hit = rows.find((r) => r.coin === want) || rows.find((r) => r.coin.toLowerCase() === want.toLowerCase());
    if (!hit) throw bad(`Unknown perp market "${want}" - use a listed coin such as BTC, ETH, SOL`, 422);
    return hit.coin;
  }
  if (!metaCache.names || Date.now() - metaCache.at > META_TTL_MS) {
    const json = await hlInfo({ type: "meta" });
    const universe = json?.universe;
    if (!Array.isArray(universe)) throw bad("Hyperliquid returned an unexpected response shape", 502);
    metaCache = { at: Date.now(), names: universe.filter((u) => u && !u.isDelisted).map((u) => String(u.name)) };
  }
  const exact = metaCache.names.find((n) => n === want);
  if (exact) return exact;
  const ci = metaCache.names.find((n) => n.toLowerCase() === want.toLowerCase());
  if (ci) return ci;
  throw bad(`Unknown perp market "${want}" - use a listed coin such as BTC, ETH, SOL`, 422);
}

function pickRow(rows, coin) {
  return rows.find((r) => r.coin === coin) || null;
}

/** When a venue next pays funding: the time the feed states while it is still
 *  ahead. Once it has just passed (the feed can carry the last payment's time
 *  for a while), it is moved on by the venue's own interval. With no interval
 *  stated, or a time more than one interval old, it is null, never a guess. */
export function nextFundingAt(stated, intervalHours, now = Date.now()) {
  const at = Number(stated);
  if (!stated || !Number.isFinite(at) || at <= 0) return null;
  const step = intervalHours > 0 ? intervalHours * 3_600_000 : null;
  if (at <= now && (step == null || now - at > step)) return null;
  const next = at > now ? at : at + (Math.floor((now - at) / step) + 1) * step;
  return next <= 8.64e15 ? new Date(next).toISOString() : null;
}

const fundingView = (hourly) => ({
  hourly: hourly == null ? null : round(hourly, 8),
  per8h: hourly == null ? null : round(hourly * 8, 8),
  aprPct: hourly == null ? null : round(hourly * HOURS_PER_YEAR * 100, 4),
});
/** The input checks of perp-dex-limits, run before payment and before any source is read. */
function readPerpDexLimitsInput(i) {
  const dex = takeDex(i.dex);
  const limit = takeLimit(i.limit, 50);
  return { dex, limit };
}
/** The input checks of perp-dex-markets, run before payment and before any source is read. */
function readPerpDexMarketsInput(i) {
  const dex = takeDex(i.dex);
  const limit = takeLimit(i.limit, 50);
  const sort = i.sort == null || i.sort === "" ? "volume" : String(i.sort);
  const sorters = {
    volume: (a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0),
    openInterest: (a, b) => (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0),
    funding: (a, b) => (b.fundingHourly ?? 0) - (a.fundingHourly ?? 0),
    change: (a, b) => (b.change24hPct ?? 0) - (a.change24hPct ?? 0),
    coin: (a, b) => a.coin.localeCompare(b.coin),
  };
  if (!Object.hasOwn(sorters, sort)) throw bad(`"sort" must be one of ${Object.keys(sorters).join(", ")}`);
  return { dex, limit, sort, sorters };
}
/** The input checks of perp-basis, run before payment and before any source is read. */
function readPerpBasisInput(i) {
  takeCoinInput(i.coin);
}
/** The input checks of perp-orderbook, run before payment and before any source is read. */
function readPerpOrderbookInput(i) {
  takeCoinInput(i.coin);
  const depth = takeLimit(i.depth, 10, 20);
  return { depth };
}
/** The input checks of perp-klines, run before payment and before any source is read. */
function readPerpKlinesInput(i) {
  takeCoinInput(i.coin);
  const limit = takeLimit(i.limit, 100);
  const interval = i.interval == null || i.interval === "" ? "1h" : String(i.interval);
  if (!Object.hasOwn(INTERVALS, interval)) throw bad(`"interval" must be one of ${Object.keys(INTERVALS).join(" ")}`);
  return { limit, interval };
}
/** The input checks of perp-open-interest, run before payment and before any source is read. */
function readPerpOpenInterestInput(i) {
  const limit = takeLimit(i.limit, 20);
  const wantCoin = i.coin != null && i.coin !== "";
  if (wantCoin) takeCoinInput(i.coin);
  return { limit, wantCoin };
}
/** The input checks of perp-funding-screener, run before payment and before any source is read. */
function readPerpFundingScreenerInput(i) {
  const limit = takeLimit(i.limit, 10, 100);
  let minVol = 1_000_000;
  if (i.minVolumeUsd != null && i.minVolumeUsd !== "") {
    const n = Number(i.minVolumeUsd);
    if (!Number.isFinite(n) || n < 0) throw bad('"minVolumeUsd" must be a non-negative number');
    minVol = n;
  }
  return { limit, minVol };
}
/** The input checks of perp-funding, run before payment and before any source is read. */
function readPerpFundingInput(i) {
  const limit = takeLimit(i.limit, 24);
  takeCoinInput(i.coin);
  return { limit };
}
/** The input checks of perp-markets, run before payment and before any source is read. */
function readPerpMarketsInput(i) {
  const limit = takeLimit(i.limit, 50);
  const sort = i.sort == null || i.sort === "" ? "volume" : String(i.sort);
  const sorters = {
    volume: (a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0),
    openInterest: (a, b) => (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0),
    funding: (a, b) => (b.fundingHourly ?? 0) - (a.fundingHourly ?? 0),
    change: (a, b) => (b.change24hPct ?? 0) - (a.change24hPct ?? 0),
    coin: (a, b) => a.coin.localeCompare(b.coin),
  };
  if (!Object.hasOwn(sorters, sort)) throw bad(`"sort" must be one of ${Object.keys(sorters).join(", ")}`);
  let filter = null;
  if (i.coins != null && i.coins !== "") {
    if (typeof i.coins !== "string") throw bad('"coins" must be a comma-separated string');
    const items = i.coins.split(",").map((s) => s.trim()).filter(Boolean);
    if (items.length === 0 || items.length > 100) throw bad('"coins" must list between 1 and 100 entries');
    for (const c of items) takeCoinInput(c);
    filter = new Set(items.map((s) => s.toLowerCase()));
  }
  return { limit, sort, sorters, filter };
}

// --- Tools ----------------------------------------------------------------
const DERIVATIVES_TOOLS_RAW = [
  // ===========================================================================
  // perp-markets - every listed perp: funding, OI, mark/oracle, 24h volume.
  // ===========================================================================
  {
    route: "POST /api/perp-markets",
    name: "Perp markets snapshot",
    slug: "perp-markets",
    category: "crypto",
    price: "$0.003",
    description:
      "Snapshot of every listed perpetual on Hyperliquid in one call: mark and oracle price, 24h change, hourly funding (plus 8h and annualized), open interest in coins and USD, 24h notional volume, impact premium and max leverage. Sort by volume, openInterest, funding or change and cap the list with limit (max 500). Keyless public data.",
    tags: ["crypto", "derivatives", "perpetuals", "funding", "open-interest", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { limit: 10 },
      inputSchema: {
        properties: {
          limit: { type: "number", description: "Rows to return (default 50, max 500)." },
          sort: { type: "string", description: "volume (default), openInterest, funding, change, or coin." },
          coins: { type: "string", description: "Optional comma-separated coin filter (e.g. \"BTC,ETH,SOL\")." },
        },
        required: [],
      },
      output: {
        example: {
          source: "hyperliquid",
          count: 2,
          totalMarkets: 230,
          sort: "volume",
          markets: [
            { coin: "BTC", markPx: 77267, oraclePx: 77236, change24hPct: 0.39, fundingHourly: 0.0000125, funding8h: 0.0001, fundingAprPct: 10.95, openInterest: 35935.67, openInterestUsd: 2776803000, volume24hUsd: 4679441788.67, premiumPct: 0.0388, maxLeverage: 40 },
          ],
          fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpMarketsInput,
    handler: async (i = {}) => {
      const { limit, sort, sorters, filter } = readPerpMarketsInput(i);
      let rows = await perpMarkets();
      const totalMarkets = rows.length;
      if (filter) rows = rows.filter((r) => filter.has(r.coin.toLowerCase()));
      rows.sort(sorters[sort]);
      return {
        source: "hyperliquid",
        count: Math.min(rows.length, limit),
        totalMarkets,
        sort,
        markets: rows.slice(0, limit),
        fetchedAt: nowIso(),
      };
    },
  },

  // ===========================================================================
  // perp-funding - one coin: current funding + history + stats.
  // ===========================================================================
  {
    route: "POST /api/perp-funding",
    name: "Perp funding rate and history",
    slug: "perp-funding",
    category: "crypto",
    price: "$0.001",
    description:
      "Current funding rate for one perpetual (hourly, per 8h and annualized) plus the last N settled hourly rates with premium, and window statistics (average, min, max, share of positive hours). limit = hours of history (default 24, max 500). Hyperliquid public data, no key.",
    tags: ["crypto", "derivatives", "perpetuals", "funding", "funding-history", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { coin: "BTC", limit: 24 },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 32, description: "Perp ticker, e.g. BTC, ETH, SOL (case-insensitive)." },
          limit: { type: "number", description: "Hourly history points to return (default 24, max 500)." },
        },
        required: ["coin"],
      },
      output: {
        example: {
          source: "hyperliquid",
          coin: "BTC",
          markPx: 77267,
          current: { hourly: 0.0000125, per8h: 0.0001, aprPct: 10.95, premiumPct: 0.0388 },
          history: [{ time: "2026-08-22T11:00:00.000Z", fundingRate: 0.0000125, premium: 0.00043 }],
          stats: { points: 24, avgHourly: 0.0000125, avgPer8h: 0.0001, avgAprPct: 10.95, minHourly: 0.0000125, maxHourly: 0.0000125, positiveSharePct: 100 },
          fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpFundingInput,
    handler: async (i = {}) => {
      const { limit } = readPerpFundingInput(i);
      const rows = await perpMarkets();
      const coin = await resolveCoin(i.coin, rows);
      const row = pickRow(rows, coin);
      // Hour-aligned, so every call for this coin and window inside the hour
      // asks for the same document and shares one read for its TTL; the
      // slice below keeps the last `limit` prints.
      const startTime = Math.floor((Date.now() - (limit + 1) * 3_600_000) / 3_600_000) * 3_600_000;
      const hist = await hlSharedInfo({ type: "fundingHistory", coin, startTime }, hlInfoDirect,
        { cacheKey: `fundingHistory|${coin}|${startTime}`, ttlMs: HL_HISTORY_TTL_MS });
      const points = (Array.isArray(hist) ? hist : [])
        .map((h) => ({ time: h.time ? new Date(Number(h.time)).toISOString() : null, fundingRate: num(h.fundingRate), premium: num(h.premium) }))
        .filter((h) => h.fundingRate != null)
        .slice(-limit);
      const rates = points.map((p) => p.fundingRate);
      const avg = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
      return {
        source: "hyperliquid",
        coin,
        markPx: row?.markPx ?? null,
        current: { ...fundingView(row?.fundingHourly ?? null), premiumPct: row?.premiumPct ?? null },
        history: points,
        stats: {
          points: rates.length,
          avgHourly: avg == null ? null : round(avg, 8),
          avgPer8h: avg == null ? null : round(avg * 8, 8),
          avgAprPct: avg == null ? null : round(avg * HOURS_PER_YEAR * 100, 4),
          minHourly: rates.length ? round(minOf(rates), 8) : null,
          maxHourly: rates.length ? round(maxOf(rates), 8) : null,
          positiveSharePct: rates.length ? round((rates.filter((r) => r > 0).length / rates.length) * 100, 2) : null,
        },
        fetchedAt: nowIso(),
      };
    },
  },

  // ===========================================================================
  // perp-funding-screener - most positive / most negative funding.
  // ===========================================================================
  {
    route: "POST /api/perp-funding-screener",
    name: "Perp funding screener",
    slug: "perp-funding-screener",
    category: "crypto",
    price: "$0.001",
    description:
      "Rank perpetuals by current funding rate: the N most positive (longs pay shorts) and N most negative (shorts pay longs) markets with hourly, 8h and annualized rates, open interest and 24h volume. minVolumeUsd filters out illiquid markets (default $1M). The carry and basis-trade screen in one call. Hyperliquid public data.",
    tags: ["crypto", "derivatives", "perpetuals", "funding", "screener", "carry"],
    discovery: {
      bodyType: "json",
      input: { limit: 5 },
      inputSchema: {
        properties: {
          limit: { type: "number", description: "Rows per side (default 10, max 100)." },
          minVolumeUsd: { type: "number", description: "Minimum 24h notional volume in USD (default 1000000, 0 disables)." },
        },
        required: [],
      },
      output: {
        example: {
          source: "hyperliquid",
          screened: 180,
          minVolumeUsd: 1000000,
          highest: [{ coin: "XYZ", fundingHourly: 0.0001, funding8h: 0.0008, fundingAprPct: 87.6, openInterestUsd: 12000000, volume24hUsd: 35000000, markPx: 1.23 }],
          lowest: [{ coin: "ABC", fundingHourly: -0.00005, funding8h: -0.0004, fundingAprPct: -43.8, openInterestUsd: 9000000, volume24hUsd: 21000000, markPx: 0.45 }],
          fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpFundingScreenerInput,
    handler: async (i = {}) => {
      const { limit, minVol } = readPerpFundingScreenerInput(i);
      const rows = (await perpMarkets()).filter((r) => r.fundingHourly != null && (r.volume24hUsd ?? 0) >= minVol);
      const slim = (r) => ({
        coin: r.coin,
        fundingHourly: r.fundingHourly,
        funding8h: r.funding8h,
        fundingAprPct: r.fundingAprPct,
        openInterestUsd: r.openInterestUsd,
        volume24hUsd: r.volume24hUsd,
        markPx: r.markPx,
      });
      const desc = [...rows].sort((a, b) => b.fundingHourly - a.fundingHourly);
      return {
        source: "hyperliquid",
        screened: rows.length,
        minVolumeUsd: minVol,
        highest: desc.slice(0, limit).map(slim),
        lowest: [...desc].reverse().slice(0, limit).map(slim),
        fetchedAt: nowIso(),
      };
    },
  },

  // ===========================================================================
  // perp-open-interest - one coin, or the top N by USD open interest.
  // ===========================================================================
  {
    route: "POST /api/perp-open-interest",
    name: "Perp open interest",
    slug: "perp-open-interest",
    category: "crypto",
    price: "$0.001",
    description:
      "Open interest for perpetuals in coins and USD notional. Pass coin for one market (with its share of total open interest) or omit it for the top N markets ranked by USD open interest plus the venue total. Hyperliquid public data, no key.",
    tags: ["crypto", "derivatives", "perpetuals", "open-interest", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { limit: 10 },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 32, description: "Optional perp ticker for a single market (e.g. BTC)." },
          limit: { type: "number", description: "Rows when ranking (default 20, max 500)." },
        },
        required: [],
      },
      output: {
        example: {
          source: "hyperliquid",
          totalOpenInterestUsd: 9500000000,
          markets: [{ coin: "BTC", openInterest: 35935.67, openInterestUsd: 2776803000, shareOfTotalPct: 29.2, markPx: 77267, volume24hUsd: 4679441788.67 }],
          fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpOpenInterestInput,
    handler: async (i = {}) => {
      const { limit, wantCoin } = readPerpOpenInterestInput(i);
      const rows = await perpMarkets();
      const total = rows.reduce((a, r) => a + (r.openInterestUsd ?? 0), 0);
      const view = (r) => ({
        coin: r.coin,
        openInterest: r.openInterest,
        openInterestUsd: r.openInterestUsd,
        shareOfTotalPct: total > 0 && r.openInterestUsd != null ? round((r.openInterestUsd / total) * 100, 4) : null,
        markPx: r.markPx,
        volume24hUsd: r.volume24hUsd,
      });
      if (wantCoin) {
        const coin = await resolveCoin(i.coin, rows);
        return { source: "hyperliquid", totalOpenInterestUsd: round(total, 2), market: view(pickRow(rows, coin)), fetchedAt: nowIso() };
      }
      const ranked = [...rows].sort((a, b) => (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0)).slice(0, limit).map(view);
      return { source: "hyperliquid", totalOpenInterestUsd: round(total, 2), count: ranked.length, markets: ranked, fetchedAt: nowIso() };
    },
  },

  // ===========================================================================
  // perp-klines - OHLCV candles for one perp.
  // ===========================================================================
  {
    route: "POST /api/perp-klines",
    name: "Perp candles (OHLCV)",
    slug: "perp-klines",
    category: "crypto",
    price: "$0.001",
    description:
      "OHLCV candles for one perpetual at intervals from 1m to 1M (1m 3m 5m 15m 30m 1h 2h 4h 8h 12h 1d 3d 1w 1M), newest last, with a window summary (open, close, change %, high, low, volume). limit = number of candles (default 100, max 500). Hyperliquid public data, no key.",
    tags: ["crypto", "derivatives", "perpetuals", "candles", "ohlcv", "klines", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { coin: "ETH", interval: "1h", limit: 24 },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 32, description: "Perp ticker, e.g. BTC, ETH, SOL." },
          interval: { type: "string", description: "Candle interval (default 1h): 1m 3m 5m 15m 30m 1h 2h 4h 8h 12h 1d 3d 1w 1M." },
          limit: { type: "number", description: "Candles to return (default 100, max 500)." },
        },
        required: ["coin"],
      },
      output: {
        example: {
          source: "hyperliquid",
          coin: "ETH",
          interval: "1h",
          count: 24,
          candles: [{ t: "2026-08-22T11:00:00.000Z", o: 2420.1, h: 2431.0, l: 2415.5, c: 2429.3, v: 1234.5, trades: 8800 }],
          summary: { open: 2380.3, close: 2429.3, changePct: 2.06, high: 2440.0, low: 2370.1, volume: 30000.2 },
          fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpKlinesInput,
    handler: async (i = {}) => {
      const { limit, interval } = readPerpKlinesInput(i);
      const coin = await resolveCoin(i.coin);
      const endTime = Date.now();
      const startTime = endTime - limit * INTERVALS[interval];
      const raw = await hlInfo({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } });
      if (!Array.isArray(raw)) throw bad("Hyperliquid returned an unexpected response shape", 502);
      const candles = raw.slice(-limit).map((c) => ({
        t: c.t ? new Date(Number(c.t)).toISOString() : null,
        o: num(c.o), h: num(c.h), l: num(c.l), c: num(c.c), v: num(c.v), trades: num(c.n),
      }));
      let summary = null;
      if (candles.length) {
        const open = candles[0].o, close = candles[candles.length - 1].c;
        summary = {
          open,
          close,
          changePct: open ? round(((close - open) / open) * 100, 4) : null,
          high: maxOf(candles.map((c) => c.h ?? -Infinity)),
          low: minOf(candles.map((c) => c.l ?? Infinity)),
          volume: round(candles.reduce((a, c) => a + (c.v ?? 0), 0), 6),
        };
      }
      return { source: "hyperliquid", coin, interval, count: candles.length, candles, summary, fetchedAt: nowIso() };
    },
  },

  // ===========================================================================
  // perp-orderbook - L2 book with spread and imbalance.
  // ===========================================================================
  {
    route: "POST /api/perp-orderbook",
    name: "Perp order book",
    slug: "perp-orderbook",
    category: "crypto",
    price: "$0.002",
    description:
      "Level-2 order book for one perpetual: best bid/ask, mid, spread (absolute and bps), up to 20 levels per side with size and order count, cumulative depth in coins and USD on each side, and the bid/ask imbalance within the requested depth. Hyperliquid public data, no key.",
    tags: ["crypto", "derivatives", "perpetuals", "orderbook", "depth", "spread", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { coin: "BTC", depth: 5 },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 32, description: "Perp ticker, e.g. BTC, ETH, SOL." },
          depth: { type: "number", description: "Levels per side to return (default 10, max 20)." },
        },
        required: ["coin"],
      },
      output: {
        example: {
          source: "hyperliquid",
          coin: "BTC",
          time: "2026-08-22T12:00:00.000Z",
          bestBid: 77279, bestAsk: 77280, mid: 77279.5, spread: 1, spreadBps: 0.129,
          bids: [{ px: 77279, sz: 3.13, n: 10 }],
          asks: [{ px: 77280, sz: 1.2, n: 4 }],
          bidDepth: { levels: 5, size: 6.1, notionalUsd: 471000 },
          askDepth: { levels: 5, size: 4.2, notionalUsd: 324000 },
          imbalance: 0.185,
          fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpOrderbookInput,
    handler: async (i = {}) => {
      const { depth } = readPerpOrderbookInput(i);
      const coin = await resolveCoin(i.coin);
      const book = await hlInfo({ type: "l2Book", coin });
      const levels = book?.levels;
      if (!Array.isArray(levels) || levels.length < 2) throw bad("Hyperliquid returned an unexpected response shape", 502);
      const side = (arr) => (Array.isArray(arr) ? arr : []).slice(0, depth).map((l) => ({ px: num(l.px), sz: num(l.sz), n: num(l.n) }));
      const bids = side(levels[0]);
      const asks = side(levels[1]);
      const agg = (arr) => {
        const size = arr.reduce((a, l) => a + (l.sz ?? 0), 0);
        const notional = arr.reduce((a, l) => a + (l.sz ?? 0) * (l.px ?? 0), 0);
        return { levels: arr.length, size: round(size, 6), notionalUsd: round(notional, 2) };
      };
      const bidDepth = agg(bids), askDepth = agg(asks);
      const bestBid = bids[0]?.px ?? null, bestAsk = asks[0]?.px ?? null;
      const mid = bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : null;
      const spread = bestBid != null && bestAsk != null ? bestAsk - bestBid : null;
      const denom = (bidDepth.notionalUsd ?? 0) + (askDepth.notionalUsd ?? 0);
      return {
        source: "hyperliquid",
        coin,
        time: book.time ? new Date(Number(book.time)).toISOString() : null,
        bestBid, bestAsk, mid: round(mid, 8), spread: round(spread, 8),
        spreadBps: mid ? round((spread / mid) * 10_000, 4) : null,
        bids, asks, bidDepth, askDepth,
        imbalance: denom > 0 ? round(((bidDepth.notionalUsd ?? 0) - (askDepth.notionalUsd ?? 0)) / denom, 4) : null,
        fetchedAt: nowIso(),
      };
    },
  },

  // ===========================================================================
  // perp-basis - mark vs oracle premium + predicted funding across venues.
  // ===========================================================================
  {
    route: "POST /api/perp-basis",
    name: "Perp premium and predicted funding",
    slug: "perp-basis",
    category: "crypto",
    price: "$0.002",
    description:
      "Basis view for one perpetual: mark, oracle and mid price, mark-vs-oracle premium in percent and bps, the impact premium the venue uses for funding, `funding` as Hyperliquid's current hourly rate (not the last settled one), and the predicted next rate per venue (rate, interval, next funding time, 8h-normalized and annualized) from Hyperliquid's predictedFundings feed. A next funding time that has just passed is moved on by the venue's interval. No key.",
    tags: ["crypto", "derivatives", "perpetuals", "basis", "premium", "predicted-funding", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { coin: "BTC" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 32, description: "Perp ticker, e.g. BTC, ETH, SOL." },
        },
        required: ["coin"],
      },
      output: {
        example: {
          source: "hyperliquid",
          coin: "BTC",
          markPx: 77267, oraclePx: 77236, midPx: 77266.5,
          markOraclePremiumPct: 0.0401, markOraclePremiumBps: 4.01,
          impactPremiumPct: 0.0388,
          funding: { hourly: 0.0000125, per8h: 0.0001, aprPct: 10.95 },
          predictedFunding: [{ venue: "HlPerp", fundingRate: 0.0000125, fundingIntervalHours: 1, nextFundingTime: "2026-08-22T13:00:00.000Z", per8h: 0.0001, aprPct: 10.95 }],
          fetchedAt: "2026-08-22T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpBasisInput,
    handler: async (i = {}) => {
      readPerpBasisInput(i);
      const rows = await perpMarkets();
      const coin = await resolveCoin(i.coin, rows);
      const row = pickRow(rows, coin);
      const predicted = await hlInfo({ type: "predictedFundings" });
      const entry = (Array.isArray(predicted) ? predicted : []).find((e) => Array.isArray(e) && e[0] === coin);
      const venues = (entry && Array.isArray(entry[1]) ? entry[1] : []).map(([venue, v]) => {
        const rate = num(v?.fundingRate);
        // No interval stated, no conversion: never read as 8 hours.
        const hours = num(v?.fundingIntervalHours) > 0 ? num(v.fundingIntervalHours) : null;
        const hourly = rate == null || hours == null ? null : rate / hours;
        return {
          venue: String(venue),
          fundingRate: rate,
          fundingIntervalHours: hours,
          nextFundingTime: nextFundingAt(v?.nextFundingTime, hours),
          per8h: hourly == null ? null : round(hourly * 8, 8),
          aprPct: hourly == null ? null : round(hourly * HOURS_PER_YEAR * 100, 4),
        };
      });
      const prem = row.markPx != null && row.oraclePx ? (row.markPx - row.oraclePx) / row.oraclePx : null;
      return {
        source: "hyperliquid",
        coin,
        markPx: row.markPx,
        oraclePx: row.oraclePx,
        midPx: row.midPx,
        markOraclePremiumPct: prem == null ? null : round(prem * 100, 6),
        markOraclePremiumBps: prem == null ? null : round(prem * 10_000, 4),
        impactPremiumPct: row.premiumPct,
        funding: fundingView(row.fundingHourly),
        predictedFunding: venues,
        fetchedAt: nowIso(),
      };
    },
  },

  // ===========================================================================
  // perp-dexs - every HIP-3 builder-deployed perp dex + the deploy auction.
  // ===========================================================================
  {
    route: "POST /api/perp-dexs",
    name: "Perp dexs (HIP-3 builder-deployed)",
    slug: "perp-dexs",
    category: "crypto",
    price: "$0.002",
    description:
      "Every builder-deployed perpetuals dex on Hyperliquid (HIP-3): dex name, full name, deployer, oracle updater and fee recipient, how many markets it lists (active vs delisted, so a wound-down dex reads as one), how many assets carry a streaming open-interest cap and the cap total, plus the current perp-deploy auction (start, end, start/current/end gas). The native dex is not a row; use perp-markets for it. Keyless public data.",
    tags: ["crypto", "derivatives", "perpetuals", "hip-3", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: {},
      inputSchema: { properties: {}, required: [] },
      output: {
        example: {
          source: "hyperliquid",
          count: 1,
          dexs: [{ dex: "xyz", fullName: "XYZ", deployer: "0x88806a71d74ad0a510b350545c9ae490912f0888", oracleUpdater: null, feeRecipient: "0x83ffcfb1f2ad843c474b2e28df86c721cb869d3a", subDeployers: 11, assetsWithOiCap: 122, totalStreamingOiCapUsd: 15820000000, fundingMultipliers: 122, markets: 123, activeMarkets: 108, delistedMarkets: 15 }],
          deployAuction: { startTime: "2026-09-18T01:00:00.000Z", endTime: "2026-09-19T08:00:00.000Z", durationSeconds: 111600, startGas: 500, currentGas: null, endGas: 500, active: false },
          fetchedAt: "2026-09-18T12:00:00.000Z",
        },
      },
    },
    handler: async () => {
      const [list, auction, allMetas] = await Promise.all([
        hlInfo({ type: "perpDexs" }),
        hlInfo({ type: "perpDeployAuctionStatus" }).catch(() => null),
        hlInfo({ type: "allPerpMetas" }).catch(() => null),
      ]);
      if (!Array.isArray(list)) throw bad("Hyperliquid returned an unexpected response shape", 502);
      const counts = marketCountsByDex(allMetas);
      const dexs = list.filter((d) => d && typeof d === "object" && d.name).map((d) => {
        const c = counts.get(String(d.name));
        // An unreadable allPerpMetas reads null, never 0: the dex may well
        // have markets we simply could not count this call.
        return { ...shapePerpDex(d), markets: c ? c.markets : null, activeMarkets: c ? c.activeMarkets : null, delistedMarkets: c ? c.delistedMarkets : null };
      });
      return { source: "hyperliquid", count: dexs.length, dexs, deployAuction: shapeDeployAuction(auction), fetchedAt: nowIso() };
    },
  },

  // ===========================================================================
  // perp-dex-markets - one HIP-3 dex's markets: the perp-markets snapshot.
  // ===========================================================================
  {
    route: "POST /api/perp-dex-markets",
    name: "Perp dex markets snapshot (HIP-3)",
    slug: "perp-dex-markets",
    category: "crypto",
    price: "$0.003",
    description:
      "Snapshot of every market on ONE builder-deployed perp dex (HIP-3): mark and oracle price, 24h change, hourly funding (plus 8h and annualized), open interest in units and USD, 24h notional volume, impact premium, max leverage, growth mode, isolated-only and margin mode, deployer fee scale, and the dex's collateral token. Coins carry the dex prefix (xyz:TSLA). Sort by volume, openInterest, funding, change or coin; limit caps the list (max 500). Keyless public data.",
    tags: ["crypto", "derivatives", "perpetuals", "hip-3", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { dex: "xyz", limit: 5 },
      inputSchema: {
        properties: {
          dex: { type: "string", maxLength: 12, description: "HIP-3 dex name, e.g. xyz (list them with perp-dexs)." },
          limit: { type: "number", description: "Rows to return (default 50, max 500)." },
          sort: { type: "string", description: "volume (default), openInterest, funding, change, or coin." },
        },
        required: ["dex"],
      },
      output: {
        example: {
          source: "hyperliquid",
          dex: "xyz",
          collateralToken: 0,
          count: 1,
          totalMarkets: 108,
          delistedMarkets: 15,
          sort: "volume",
          markets: [{ coin: "xyz:TSLA", markPx: 431.2, oraclePx: 431.1, change24hPct: 1.2, fundingHourly: 0.00000625, funding8h: 0.00005, fundingAprPct: 5.475, openInterest: 8837.2, openInterestUsd: 3810601, volume24hUsd: 158407743.45, premiumPct: -0.0051, maxLeverage: 20, szDecimals: 3, dex: "xyz", growthMode: "enabled", onlyIsolated: false, marginMode: null, deployerFeeScale: 1 }],
          fetchedAt: "2026-09-18T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpDexMarketsInput,
    handler: async (i = {}) => {
      const { dex, limit, sort, sorters } = readPerpDexMarketsInput(i);
      const { rows, delisted, collateralToken } = await perpMarketsDoc(dex);
      rows.sort(sorters[sort]);
      return {
        source: "hyperliquid",
        dex,
        collateralToken,
        count: Math.min(rows.length, limit),
        totalMarkets: rows.length,
        delistedMarkets: delisted,
        sort,
        markets: rows.slice(0, limit),
        ...(rows.length ? {} : { note: delisted ? `Every one of this dex's ${delisted} markets is delisted: the dex has wound down, so there is nothing live to quote.` : "This dex lists no markets yet." }),
        fetchedAt: nowIso(),
      };
    },
  },

  // ===========================================================================
  // perp-dex-limits - one HIP-3 dex's OI caps, transfer cap, net deposit.
  // ===========================================================================
  {
    route: "POST /api/perp-dex-limits",
    name: "Perp dex limits and status (HIP-3)",
    slug: "perp-dex-limits",
    category: "crypto",
    price: "$0.002",
    description:
      "Risk limits and status of ONE builder-deployed perp dex (HIP-3): total open-interest cap, per-perp OI size cap, max transfer notional, the per-coin OI caps, the coins currently AT their OI cap, and the dex's total net deposit. Three keyless reads (perpDexLimits, perpDexStatus, perpsAtOpenInterestCap) in one call.",
    tags: ["crypto", "derivatives", "perpetuals", "hip-3", "hyperliquid"],
    discovery: {
      bodyType: "json",
      input: { dex: "xyz", limit: 5 },
      inputSchema: {
        properties: {
          dex: { type: "string", maxLength: 12, description: "HIP-3 dex name, e.g. xyz (list them with perp-dexs)." },
          limit: { type: "number", description: "Per-coin cap rows to return, largest first (default 50, max 500)." },
        },
        required: ["dex"],
      },
      output: {
        example: {
          source: "hyperliquid",
          dex: "xyz",
          totalOiCapUsd: 10000000000,
          oiSzCapPerPerpUsd: 20000000000,
          maxTransferNtlUsd: 3000000000,
          totalNetDepositUsd: 1089269477.99,
          count: 1,
          totalCoins: 122,
          coinOiCaps: [{ coin: "xyz:SP500", oiCapUsd: 1250000000 }],
          atOiCap: { count: 0, coins: [] },
          fetchedAt: "2026-09-18T12:00:00.000Z",
        },
      },
    },
    validateInput: readPerpDexLimitsInput,
    handler: async (i = {}) => {
      const { dex, limit } = readPerpDexLimitsInput(i);
      const [limits, status, atCap] = await Promise.all([
        dexInfo(dex, { type: "perpDexLimits" }),
        dexInfo(dex, { type: "perpDexStatus" }).catch(() => null),
        dexInfo(dex, { type: "perpsAtOpenInterestCap" }).catch(() => null),
      ]);
      if (!limits || typeof limits !== "object") throw bad("Hyperliquid returned an unexpected response shape", 502);
      const caps = pairsToRows(sourceField(limits, "coinToOiCap", "list", "Hyperliquid"), "oiCapUsd").sort((a, b) => (b.oiCapUsd ?? 0) - (a.oiCapUsd ?? 0));
      const capped = Array.isArray(atCap) ? atCap.filter((c) => typeof c === "string") : [];
      return {
        source: "hyperliquid",
        dex,
        totalOiCapUsd: num(limits.totalOiCap),
        oiSzCapPerPerpUsd: num(limits.oiSzCapPerPerp),
        maxTransferNtlUsd: num(limits.maxTransferNtl),
        totalNetDepositUsd: round(num(status?.totalNetDeposit), 2),
        count: Math.min(caps.length, limit),
        totalCoins: caps.length,
        coinOiCaps: caps.slice(0, limit),
        atOiCap: { count: capped.length, coins: capped },
        fetchedAt: nowIso(),
      };
    },
  },
];
// An answer built from a stale shared read says so in fields.
export const DERIVATIVES_TOOLS = labelHlStaleness(DERIVATIVES_TOOLS_RAW);
// The perpetuals tools read Hyperliquid's public info API alone, credited by
// name and link on every answer (src/data-attribution.js).
for (const t of DERIVATIVES_TOOLS) if (t.slug.startsWith("perp-")) creditAnswers(t, HYPERLIQUID_ATTRIBUTION);

export const __test = {
  resetMetaCache: () => { metaCache = { at: 0, names: null }; __hlShared.clear(); },
  shapePerpDex,
  shapeDeployAuction,
  pairsToRows,
  takeDex,
  INTERVALS,
  HL_INFO,
};

// Every handler runs under one budget (src/upstream-deadline.js).
underBudgetAll(DERIVATIVES_TOOLS, PAYMENT_WINDOW_BUDGET_MS);

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(DERIVATIVES_TOOLS, ["perp-basis", "perp-dex-limits", "perp-dex-markets", "perp-dexs", "perp-funding", "perp-funding-screener", "perp-klines", "perp-markets", "perp-open-interest", "perp-orderbook"], "Hyperliquid public info API, application use");
